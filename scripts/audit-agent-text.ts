import { existsSync, readdirSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

type ClaimClass = "restates code or types" | "mechanically enforceable" | "irreducible judgment call";

type InventoryRow = {
  path: string;
  bytes: number;
  kind: string;
  claims: number;
  restates: number;
  enforceable: number;
  judgment: number;
};

const root = process.cwd();
const inventoryPath = join(root, "reports/agent-text-audit/inventory.tsv");
const summaryPath = join(root, "reports/agent-text-audit/inventory.md");
// This repository's own definition: the top-level dot-folder that holds a factory.yaml.
const definitionDir = `${readdirSync(root).find((name) => name.startsWith(".") && existsSync(join(root, name, "factory.yaml"))) ?? "<none>"}/`;

const isMarkdown = (path: string) => /(?:^|\/)[^/]+\.md$/i.test(path);
const isCursorRule = (path: string) => /(?:^|\/)(?:\.cursorrules|[^/]*\.mdc|cursor[^/]*\.md)$/i.test(path);

async function walk(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const children = await Promise.all(
    entries
      .filter((entry) => !entry.name.startsWith(".git") && entry.name !== "node_modules")
      .map(async (entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
      }),
  );
  return children.flat();
}

function kindFor(path: string): string | undefined {
  const normalized = relative(root, path);
  if (normalized.startsWith("reports/")) return undefined;
  if (normalized.startsWith("apps/backend/test/")) {
    if (normalized.includes("/open-factory-spec/docs/")) return "vendored spec documentation";
    return normalized.endsWith("/SKILL.md") ? "test fixture" : undefined;
  }
  if (normalized.startsWith(".agents/skills/")) return "vendored skill";
  if (/(^|\/)AGENTS\.md$/i.test(normalized)) return "agent instructions";
  if (/(^|\/)(?:SKILL\.md|skills\/.*\.md)$/i.test(normalized))
    return normalized.startsWith(definitionDir) ? "factory runtime prompt" : "skill";
  if (isCursorRule(normalized)) return "cursor rule";
  if (normalized.startsWith("docs/adr/")) return "architecture decision";
  if (normalized.startsWith("docs/agents/")) return "agent/domain guidance";
  if (normalized.startsWith(definitionDir)) return "factory runtime prompt";
  if (normalized === "apps/backend/schemas/open-factory-spec/README.md") return "vendored spec documentation";
  if (
    [
      "CODING_STANDARDS.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "GLOSSARY.md",
      "packages/README.md",
      "docs/layout.md",
      "docs/running.md",
      "docs/testing.md",
      "docs/reference/code-comments.md",
    ].includes(normalized)
  ) {
    return "repository guidance";
  }
  return undefined;
}

function classify(line: string, inCode: boolean): ClaimClass | undefined {
  const trimmed = line.trim();
  if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^\|?\s*-{3,}/.test(trimmed)) return undefined;
  if (inCode || /^[-*+]\s+`?\.?\/?[\w./-]+`?\s*(?:→|#|$)/.test(trimmed)) {
    return "restates code or types";
  }
  if (
    /\b(?:must|never|always|required|prohibited|forbidden|fail(?:s)?|run|execute|validate|check|assert|enforce|pass|reject|delete|do not|don't|cannot|only)\b/i.test(
      trimmed,
    ) ||
    /^[-*+]\s+(?:use|read|keep|write|add|remove|set|avoid|prefer|follow|include|record|return|leave|make|test)\b/i.test(
      trimmed,
    )
  ) {
    return "mechanically enforceable";
  }
  if (
    /\b(?:schema|type|interface|path|file|command|script|json|yaml|frontmatter|field|property|endpoint|route|API|CI)\b/i.test(
      trimmed,
    )
  ) {
    return "restates code or types";
  }
  return "irreducible judgment call";
}

function markdownEscape(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\r", "").replaceAll("\n", " ");
}

async function main() {
  const files = (await walk(root))
    .filter((path) => isMarkdown(path) || isCursorRule(relative(root, path)))
    .map((path) => ({ path, kind: kindFor(path) }))
    .filter((entry): entry is { path: string; kind: string } => Boolean(entry.kind))
    .sort((a, b) => a.path.localeCompare(b.path));

  const rows: InventoryRow[] = [];
  const claims: string[] = ["path\tline\tclass\tclaim"];
  for (const file of files) {
    const text = await readFile(file.path, "utf8");
    const bytes = (await stat(file.path)).size;
    let inCode = false;
    const counts = { claims: 0, restates: 0, enforceable: 0, judgment: 0 };
    for (const [index, rawLine] of text.split("\n").entries()) {
      if (/^\s*```/.test(rawLine)) {
        inCode = !inCode;
        continue;
      }
      const claimClass = classify(rawLine, inCode);
      if (!claimClass) continue;
      counts.claims += 1;
      if (claimClass === "restates code or types") counts.restates += 1;
      if (claimClass === "mechanically enforceable") counts.enforceable += 1;
      if (claimClass === "irreducible judgment call") counts.judgment += 1;
      claims.push(`${relative(root, file.path)}\t${index + 1}\t${claimClass}\t${markdownEscape(rawLine.trim())}`);
    }
    rows.push({ path: relative(root, file.path), bytes, kind: file.kind, ...counts });
  }

  const total = rows.reduce(
    (sum, row) => ({
      files: sum.files + 1,
      bytes: sum.bytes + row.bytes,
      claims: sum.claims + row.claims,
      restates: sum.restates + row.restates,
      enforceable: sum.enforceable + row.enforceable,
      judgment: sum.judgment + row.judgment,
    }),
    { files: 0, bytes: 0, claims: 0, restates: 0, enforceable: 0, judgment: 0 },
  );

  const inventory = [
    "path\tbytes\tkind\tclaims\trestates_code_or_types\tmechanically_enforceable\tirreducible_judgment",
    ...rows.map((row) =>
      [row.path, row.bytes, row.kind, row.claims, row.restates, row.enforceable, row.judgment].join("\t"),
    ),
    "",
  ].join("\n");
  const summary = [
    "# Agent-facing text inventory",
    "",
    "Generated by `bun run audit:agent-text`. Every Markdown file an agent may be pointed at, with its size and a keyword",
    "heuristic that sorts each non-empty line into one of the three audit classes. The heuristic is a triage aid, not",
    "the decision: the hand classification and the ablation that decides what stays are in [README.md](README.md).",
    "",
    "| Files | Bytes | Lines classified | Restates code or types | Mechanically enforceable | Judgment |",
    "| ---: | ---: | ---: | ---: | ---: | ---: |",
    `| ${total.files} | ${total.bytes} | ${total.claims} | ${total.restates} | ${total.enforceable} | ${total.judgment} |`,
    "",
    "| Path | Bytes | Kind | Lines | Restates | Enforceable | Judgment |",
    "| --- | ---: | --- | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (row) =>
        `| ${row.path} | ${row.bytes} | ${row.kind} | ${row.claims} | ${row.restates} | ${row.enforceable} | ${row.judgment} |`,
    ),
    "",
  ].join("\n");

  await mkdir(dirname(inventoryPath), { recursive: true });
  await writeFile(inventoryPath, inventory);
  await writeFile(summaryPath, summary);
  process.stdout.write(`audited ${total.files} files, ${total.bytes} bytes, ${total.claims} claims\n`);
}

await main();
