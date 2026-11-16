/**
 * JSX to Markdown. A template is JSX; `jsx` (see jsx-runtime.ts) turns each element into a Markdown string as it is built.
 * Lowercase tags are HTML tags with a Markdown form; capitalised tags are component functions.
 */

import type { Run } from "./db.js";

/** What a template can put in a child slot. `false`, `true`, `null` and `undefined` render nothing. */
export type Node = string | number | boolean | null | undefined | Node[];

type Props = Record<string, unknown>;
type Component = (props: Props & { children: Node[] }) => string;

/** The pieces a child list prints: arrays are flattened, empty values are dropped. */
function parts(children: Node[]): string[] {
  return children.flat(Infinity as 1).flatMap((c) => (c == null || typeof c === "boolean" || c === "" ? [] : [String(c)]));
}

export function Fragment(props: { children?: Node[] }): string {
  return parts(props.children ?? []).join("\n\n");
}

/** The JSX factory the compiler calls (through jsx-runtime.ts) for every element. */
export function jsx(type: string | Component, props: Props): string {
  const { children: raw, ...rest } = props;
  const children: Node[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw as Node];
  if (typeof type === "function") return type({ ...rest, children });
  props = rest;
  const items = parts(children);
  if (type === "p") return items.join("");
  if (type === "li") return items.join("");
  const level = /^h([1-6])$/.exec(type)?.[1];
  if (level) return `${"#".repeat(Number(level))} ${items.join("")}`;
  if (type === "strong") return `**${items.join("")}**`;
  if (type === "em") return `*${items.join("")}*`;
  if (type === "code") return `\`${items.join("")}\``;
  if (type === "a") return `[${items.join("")}](${String(props.href)})`;
  if (type === "ul") return items.map((c) => `- ${c}`).join("\n");
  if (type === "ol") return items.map((c, i) => `${i + 1}. ${c}`).join("\n");
  throw new Error(`unknown tag: ${type}`);
}

/** What a template can read: the run being rendered and the limits from factory.yaml. */
export interface Context {
  run: Run;
  maxFixAttempts: number;
}

let current: Context | undefined;
/** Per-render state that components may set; `frontmatter` is printed at the top of the output. */
let state: { frontmatter?: string } | undefined;

/** Called by <Frontmatter>: the renderer prints this text first, wherever the component sits. */
export function setFrontmatter(text: string): void {
  if (state === undefined) throw new Error("Frontmatter can only be used inside a template");
  if (state.frontmatter !== undefined) throw new Error("only one Frontmatter is allowed in a template");
  state.frontmatter = text;
}

/** The context of the render in progress. */
export function context(): Context {
  if (current === undefined) throw new Error("run data is only available while a template renders");
  return current;
}

/** The run of the render in progress; `run.plan` in a template reads the current run. */
export const run: Run = new Proxy({} as Run, { get: (_t, key) => Reflect.get(context().run, key) });

/** Print a template (a function that returns JSX) for one context. A plain string passes through. */
export function render(template: string | (() => string), ctx?: Context): string {
  if (typeof template === "string") return template;
  const outer = { ctx: current, state };
  current = ctx;
  state = {};
  try {
    const body = template();
    const front = state.frontmatter;
    return front === undefined ? body : body === "" ? front : `${front}\n\n${body}`;
  } finally {
    current = outer.ctx;
    state = outer.state;
  }
}
