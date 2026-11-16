/**
 * The definition's templates: messages/<name>.tsx (text the factory posts for people) and
 * prompts/<step>.tsx (the prompt each step's agent receives). Each file default-exports a
 * component that takes the props below and returns Markdown.
 *
 * A template imports the core only as "factory" (src/factory.ts: the core's components, `run` and
 * these types). The core compiles each file with esbuild and runs it against its own modules, so a
 * template shares the render context of the core.
 */
import { buildSync, type BuildFailure } from "esbuild";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import * as api from "./factory.js";
import * as runtime from "./jsx-runtime.js";
import { isDir } from "./paths.js";

/** What the pull request body shows besides the run itself. */
export interface PrBodyData {
  repo: string;
  /** The branch that holds the evidence files, or null when none were pushed. */
  evidenceBranch: string | null;
  evidenceNames: string[];
  /** The model that wrote the change. */
  coderModel: string;
  /** The test command's output; empty when there is none. */
  testOutput: string;
}

type None = Record<string, never>;

/** messages/<name>.tsx -> its props. The run being reported on is `run` (from "factory"). */
export interface MessageProps {
  /** Issue comment: the foreman's restated deliverable, before any coding. */
  deliverable: { deliverable: string; verification: string };
  /** Issue comment: the foreman's questions. */
  "needs-info": { questions: string[] };
  /** Issue comment: the plan (`run.plan`) waits for `/factory approve`. */
  "plan-approval": None;
  /** Issue comment: the link to the pull request. */
  "pr-opened": { prUrl: string };
  /** Issue comment: the run stopped and needs a person. */
  escalated: { reason: string };
  /** Issue comment: the factory will not work on the issue. */
  rejected: { reason: string };
  /** The pull request description. */
  "pr-body": PrBodyData;
  /** The SuperPlane work order body. */
  "work-order": None;
  /** The SuperPlane artifact for the plan (`run.plan`). */
  plan: None;
  /** The SuperPlane artifact for the verifier's verdict (`run.verdict`). */
  verdict: None;
}

/** prompts/<step>.tsx -> its props. `agentPrompt` is the body of the step's agents/<name>/agent.md. */
export interface PromptProps {
  triage: { agentPrompt: string; instruction: string };
  plan: { agentPrompt: string };
  implement: { agentPrompt: string; protectedPaths: string[]; testCommand: string | null };
  verify: { agentPrompt: string };
}

export type MessageName = keyof MessageProps;
export type PromptName = keyof PromptProps;

export const MESSAGES: readonly MessageName[] = [
  "deliverable",
  "needs-info",
  "plan-approval",
  "pr-opened",
  "escalated",
  "rejected",
  "pr-body",
  "work-order",
  "plan",
  "verdict",
];
export const PROMPTS: readonly PromptName[] = ["triage", "plan", "implement", "verify"];

/** The template directories of a definition and the names each must hold. */
export const TEMPLATE_DIRS: Readonly<Record<string, readonly string[]>> = { messages: MESSAGES, prompts: PROMPTS };

export type Template<P = any> = (props: P) => string;

/** The core modules a template may import, by specifier. */
const MODULES: Record<string, unknown> = { factory: api, "factory/jsx-runtime": runtime, "factory/jsx-dev-runtime": runtime };

function buildError(e: unknown): string {
  const errors = (e as Partial<BuildFailure>).errors;
  if (!errors || errors.length === 0) return e instanceof Error ? e.message : String(e);
  const first = errors[0]!;
  const at = first.location ? `${first.location.line}:${first.location.column}: ` : "";
  return `${at}${first.text}`;
}

/** Compile one template file; returns its default export. Throws with the file's path on any problem. */
export function compile(path: string): Template {
  let code: string;
  try {
    const out = buildSync({
      entryPoints: [path],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "neutral",
      target: "es2022",
      jsx: "automatic",
      jsxImportSource: "factory",
      external: ["factory", "factory/*"],
      logLevel: "silent",
    });
    code = out.outputFiles[0]!.text;
  } catch (e) {
    throw new Error(`${path}: ${buildError(e)}`);
  }
  const module = { exports: {} as Record<string, unknown> };
  const require = (id: string): unknown => {
    if (!Object.hasOwn(MODULES, id)) throw new Error(`${path}: imports "${id}"; a template may import only "factory" and definition files`);
    return MODULES[id];
  };
  try {
    new Function("require", "module", "exports", code)(require, module, module.exports);
  } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const fn = module.exports.default;
  if (typeof fn !== "function") throw new Error(`${path}: has no default export function`);
  return fn as Template;
}

/** The .tsx files directly in dir, by name without the extension. */
export function templateFiles(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  if (!isDir(dir)) return files;
  for (const n of readdirSync(dir).sort()) {
    if (n.endsWith(".tsx") && !n.startsWith(".")) files.set(n.slice(0, -".tsx".length), join(dir, n));
  }
  return files;
}

/** Compile the templates `names` of `<root>/<sub>/`; throws when one is missing. */
export function loadTemplates(root: string, sub: string, names: readonly string[]): Map<string, Template> {
  const files = templateFiles(join(root, sub));
  const missing = names.filter((n) => !files.has(n));
  if (missing.length > 0) throw new Error(`${sub}/ lacks: ${missing.map((n) => `${n}.tsx`).join(", ")}`);
  return new Map(names.map((n) => [n, compile(files.get(n)!)]));
}
