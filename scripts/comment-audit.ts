import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import ts from "typescript";
import { Lexer } from "yaml";

import { isExemptComment } from "./oxlint/shared/comment-exemptions.ts";

type Comment = { file: string; pos: number; end: number; startLine: number; endLine: number; text: string };
type Span = { pos: number; end: number };

const root = resolve(import.meta.dirname, "..");
const baselinePath = resolve(root, "oxlint.comment-baseline.ts");
const codeRoots = ["apps/", "packages/", "scripts/", "deploy/", "docker/", ".github/"];
const scriptExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const yamlExtensions = [".yml", ".yaml"];
const hashExtensions = [".sh", ".toml", ".env"];

const hasExtension = (file: string, extensions: readonly string[]) => extensions.some((ext) => file.endsWith(ext));

const trackedFiles = () => execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).trim().split("\n");

const definitionRoots = trackedFiles()
  .filter((file) => /^\.[^/]+\/factory\.yaml$/u.test(file))
  .map((file) => `${file.split("/")[0]}/`);

const roots = [...codeRoots, ...definitionRoots];

const isTarget = (file: string) =>
  roots.some((prefix) => file.startsWith(prefix)) &&
  !/\.gen\.[cm]?[jt]sx?$/u.test(file) &&
  !file.startsWith("apps/backend/test/corpus/warp-factory-examples/") &&
  hasExtension(file, [...scriptExtensions, ...yamlExtensions, ...hashExtensions]);

const isOxlintCovered = (file: string) =>
  (file.startsWith("apps/") || file.startsWith("packages/")) && hasExtension(file, scriptExtensions);

const trackedTargets = () => trackedFiles().filter(isTarget).sort();

const lineAt = (text: string, position: number) => text.slice(0, position).split("\n").length;

const scriptKind = (file: string) =>
  hasExtension(file, [".tsx", ".jsx"])
    ? ts.ScriptKind.TSX
    : hasExtension(file, [".js", ".mjs", ".cjs"])
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;

const isJsDoc = (node: ts.Node) =>
  node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;

function scriptLeaves(file: string, text: string): ts.Node[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const walk = (node: ts.Node): ts.Node[] => {
    if (isJsDoc(node)) return [];
    const children = node.getChildren(source);
    return children.length === 0 ? [node] : children.flatMap(walk);
  };
  return walk(source);
}

function scriptCommentSpans(file: string, text: string): Span[] {
  const leaves = scriptLeaves(file, text);
  const isJsxText = (leaf: ts.Node | undefined) => leaf?.kind === ts.SyntaxKind.JsxText;
  const spans = leaves.flatMap((leaf, index) => [
    ...(isJsxText(leaf) ? [] : (ts.getLeadingCommentRanges(text, leaf.getFullStart()) ?? [])),
    ...(isJsxText(leaf) || isJsxText(leaves[index + 1])
      ? []
      : (ts.getTrailingCommentRanges(text, leaf.getEnd()) ?? [])),
  ]);
  return [...new Map(spans.map((span) => [span.pos, { pos: span.pos, end: span.end }])).values()];
}

const commentValue = (raw: string) =>
  raw.startsWith("//")
    ? raw.slice(2)
    : raw.startsWith("/*")
      ? raw.slice(2, raw.endsWith("*/") ? -2 : undefined)
      : raw.slice(1);

function yamlCommentSpans(text: string): Span[] {
  const tokens = [...new Lexer().lex(text)];
  const markers = new Set(["\u0002", "\u0018", "\u001f"]);
  const offsets = tokens.reduce<number[]>(
    (acc, token) => [...acc, (acc.at(-1) ?? 0) + (markers.has(token) ? 0 : token.length)],
    [],
  );
  return tokens.flatMap((token, index) => {
    const pos = (offsets[index] ?? 0) - token.length;
    return token.startsWith("#") && text.startsWith(token, pos) ? [{ pos, end: pos + token.length }] : [];
  });
}

function hashCommentSpans(text: string): Span[] {
  const lineStarts = text
    .split("\n")
    .reduce<number[]>((acc, line) => [...acc, (acc.at(-1) ?? 0) + line.length + 1], [0]);
  return text.split("\n").flatMap((line, index) => {
    const match = /^(\s*)#/u.exec(line);
    if (match === null || (index === 0 && line.startsWith("#!"))) return [];
    const pos = (lineStarts[index] ?? 0) + (match[1]?.length ?? 0);
    return [{ pos, end: (lineStarts[index] ?? 0) + line.length }];
  });
}

export function comments(file: string, text: string): Comment[] {
  const spans = hasExtension(file, scriptExtensions)
    ? scriptCommentSpans(file, text)
    : hasExtension(file, yamlExtensions)
      ? yamlCommentSpans(text)
      : hashCommentSpans(text);
  return spans
    .map((span) => ({
      file,
      ...span,
      startLine: lineAt(text, span.pos),
      endLine: lineAt(text, span.end),
      text: commentValue(text.slice(span.pos, span.end)),
    }))
    .filter((comment) => !isExemptComment(comment.text))
    .sort((left, right) => left.pos - right.pos);
}

function emptyJsxExpression(file: string, text: string, comment: Comment): Span | null {
  if (!hasExtension(file, [".tsx", ".jsx"])) return null;
  const before = text.slice(0, comment.pos).trimEnd();
  const after = text.slice(comment.end).trimStart();
  if (!before.endsWith("{") || !after.startsWith("}")) return null;
  const pos = before.length - 1;
  const end = text.length - after.length + 1;
  return text.slice(pos + 1, end - 1).trim() === text.slice(comment.pos, comment.end) ? { pos, end } : null;
}

function removeSpan(text: string, span: Span): string {
  const lineStart = text.lastIndexOf("\n", span.pos - 1) + 1;
  const newline = text.indexOf("\n", span.end);
  const lineEnd = newline === -1 ? text.length : newline;
  const before = text.slice(lineStart, span.pos);
  const after = text.slice(span.end, lineEnd);
  if (before.trim() === "" && after.trim() === "") {
    return text.slice(0, lineStart) + text.slice(newline === -1 ? text.length : newline + 1);
  }
  if (after.trim() === "") return text.slice(0, lineStart) + before.trimEnd() + text.slice(span.end);
  const glue = before.trim() === "" || /^\s/u.test(after) || /\s$/u.test(before) ? "" : " ";
  return text.slice(0, span.pos) + glue + text.slice(span.end);
}

export function strip(file: string, text: string, keep: (comment: Comment) => boolean = () => false): string {
  return comments(file, text)
    .filter((comment) => !keep(comment))
    .reverse()
    .reduce((current, comment) => removeSpan(current, emptyJsxExpression(file, current, comment) ?? comment), text);
}

function codeFingerprint(file: string, text: string): string[] {
  if (!hasExtension(file, scriptExtensions)) {
    return comments(file, text)
      .reverse()
      .reduce((current, comment) => current.slice(0, comment.pos) + current.slice(comment.end), text)
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line !== "");
  }
  const leaves = scriptLeaves(file, text);
  const emptyJsx = new Set(
    leaves
      .map((leaf) => leaf.parent)
      .filter((parent) => parent !== undefined && ts.isJsxExpression(parent) && parent.expression === undefined),
  );
  return leaves
    .filter((leaf) => !emptyJsx.has(leaf.parent))
    .map((leaf) => (leaf.kind === ts.SyntaxKind.JsxText ? leaf.getText().replace(/\s+/gu, " ").trim() : leaf.getText()))
    .filter((token) => token !== "");
}

const readBaseline = (): Record<string, number> => {
  const match = /=\s*(\{[\s\S]*\})\s*;?\s*$/u.exec(readFileSync(baselinePath, "utf8"));
  return match?.[1] === undefined ? {} : JSON.parse(match[1].replace(/,(\s*\})/gu, "$1"));
};

const writeBaseline = (counts: Record<string, number>) =>
  writeFileSync(
    baselinePath,
    `export const commentBaseline: Record<string, number> = ${JSON.stringify(
      Object.fromEntries(
        Object.entries(counts)
          .filter(([, count]) => count > 0)
          .sort(([left], [right]) => left.localeCompare(right)),
      ),
      null,
      2,
    )};\n`,
  );

const readTarget = (file: string) => readFileSync(resolve(root, file), "utf8");

const selectFiles = (paths: string[]) =>
  paths.length === 0
    ? trackedTargets()
    : trackedTargets().filter((file) =>
        paths.some((path) => file === path || file.startsWith(path.replace(/\/?$/u, "/"))),
      );

const commands: Record<string, (args: string[]) => number> = {
  list(args) {
    const context = 3;
    const register = selectFiles(args).flatMap((file) => {
      const text = readTarget(file);
      const lines = text.split("\n");
      return comments(file, text).map((comment) => ({
        id: `${file}:${comment.startLine}`,
        file,
        lines: [comment.startLine, comment.endLine],
        comment: comment.text.trim(),
        context: lines.slice(Math.max(0, comment.startLine - 1 - context), comment.endLine + context).join("\n"),
      }));
    });
    process.stdout.write(`${JSON.stringify(register, null, 1)}\n`);
    return 0;
  },
  count(args) {
    const all = selectFiles(args).flatMap((file) => comments(file, readTarget(file)));
    const lines = selectFiles(args).reduce((total, file) => {
      const text = readTarget(file);
      return total + text.split("\n").length - strip(file, text).split("\n").length;
    }, 0);
    console.log(
      `${all.length} comments in ${new Set(all.map((comment) => comment.file)).size} files; deleting them all removes ${lines} lines.`,
    );
    return 0;
  },
  strip(args) {
    const changed = selectFiles(args).filter((file) => {
      const text = readTarget(file);
      const next = strip(file, text);
      if (next !== text) writeFileSync(resolve(root, file), next);
      return next !== text;
    });
    console.log(changed.join("\n"));
    return 0;
  },
  verify(args) {
    const ref = args[0] ?? "HEAD";
    const changed = execFileSync("git", ["diff", "--name-only", ref, "--"], { cwd: root, encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(isTarget);
    const failures = changed.filter((file) => {
      const before = execFileSync("git", ["show", `${ref}:${file}`], { cwd: root, encoding: "utf8" });
      return JSON.stringify(codeFingerprint(file, before)) !== JSON.stringify(codeFingerprint(file, readTarget(file)));
    });
    failures.forEach((file) => console.error(`code changed beyond comments: ${file}`));
    console.log(
      `${changed.length - failures.length} of ${changed.length} changed files differ from ${ref} in comments only.`,
    );
    return failures.length === 0 ? 0 : 1;
  },
  baseline(args) {
    const counts = Object.fromEntries(trackedTargets().map((file) => [file, comments(file, readTarget(file)).length]));
    const current = args.includes("--init") ? counts : readBaseline();
    writeBaseline(
      Object.fromEntries(
        Object.entries(current).map(([file, allowed]) => [file, Math.min(allowed, counts[file] ?? 0)]),
      ),
    );
    return 0;
  },
  check() {
    const baseline = readBaseline();
    const problems = trackedTargets()
      .filter((file) => !isOxlintCovered(file))
      .flatMap((file) => {
        const found = comments(file, readTarget(file));
        const allowed = baseline[file] ?? 0;
        if (found.length > allowed) {
          return found.length - allowed === found.length
            ? found.map(
                (comment) =>
                  `${file}:${comment.startLine}: comments are banned; delete it (docs/reference/code-comments.md).`,
              )
            : [
                `${file}: ${found.length} comments, but ${baselinePath.slice(root.length + 1)} allows ${allowed}. Delete comments.`,
              ];
        }
        return found.length < allowed
          ? [
              `${file}: ${found.length} comments, fewer than the ${allowed} the baseline allows. Run \`bun scripts/comment-audit.ts baseline\`.`,
            ]
          : [];
      });
    problems.forEach((problem) => console.error(problem));
    return problems.length === 0 ? 0 : 1;
  },
};

if (import.meta.main) {
  const [command = "", ...args] = process.argv.slice(2);
  const run = commands[command];
  if (run === undefined) {
    console.error(`Usage: bun scripts/comment-audit.ts <${Object.keys(commands).join("|")}> [paths...]`);
    process.exit(2);
  }
  process.exit(run(args));
}
