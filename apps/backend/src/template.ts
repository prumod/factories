/**
 * JSX to Markdown. A template is JSX; `jsx` (see jsx-runtime.ts) turns each element into a Markdown string as it is built.
 * Lowercase tags are HTML tags with a Markdown form; capitalised tags are component functions.
 */

/** What a template can put in a child slot. `false`, `true`, `null` and `undefined` render nothing. */
export type Node = string | number | boolean | null | undefined | Array<Node>;

type Props = Record<string, unknown>;
type Component = (props: Props & { children: Array<Node> }) => string;

/** The pieces a child list prints: arrays are flattened, empty values are dropped. */
function parts(children: Array<Node>): Array<string> {
  return children
    .flat(Infinity as 1)
    .flatMap((c) => (c === null || c === undefined || typeof c === "boolean" || c === "" ? [] : [String(c)]));
}

export function Fragment(props: { children?: Array<Node> }): string {
  return parts(props.children ?? []).join("\n\n");
}

/** An inline code span that no backtick in `text` can end: its fence is longer than any run of backticks inside. */
function codeSpan(text: string): string {
  const fence = "`".repeat(Math.max(1, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return /^`|`$/.test(text) ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/** The JSX factory the compiler calls (through jsx-runtime.ts) for every element. */
export function jsx(type: string | Component, props: Props): string {
  const { children: raw, ...rest } = props;
  const children: Array<Node> = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw as Node];
  if (typeof type === "function") return type({ ...rest, children });
  props = rest;
  const items = parts(children);
  if (type === "p") return items.join("");
  if (type === "li") return items.join("");
  const level = /^h([1-6])$/.exec(type)?.[1];
  if (level) return `${"#".repeat(Number(level))} ${items.join("")}`;
  if (type === "strong") return `**${items.join("")}**`;
  if (type === "em") return `*${items.join("")}*`;
  if (type === "code") return codeSpan(items.join(""));
  if (type === "a") return `[${items.join("")}](${String(props.href)})`;
  if (type === "ul") return items.map((c) => `- ${c}`).join("\n");
  if (type === "ol") return items.map((c, i) => `${i + 1}. ${c}`).join("\n");
  throw new Error(`unknown tag: ${type}`);
}

/** Per-render state that components may set; `frontmatter` is printed at the top of the output. */
let state: { frontmatter?: string } | undefined;

/** Called by <Frontmatter>: the renderer prints this text first, wherever the component sits. */
export function setFrontmatter(text: string): void {
  if (state === undefined) throw new Error("Frontmatter can only be used inside a template");
  if (state.frontmatter !== undefined) throw new Error("only one Frontmatter is allowed in a template");
  state.frontmatter = text;
}

/** Print a template (a function that returns JSX). A plain string passes through. */
export function render(template: string | (() => string)): string {
  if (typeof template === "string") return template;
  const outer = state;
  state = {};
  try {
    const body = template();
    const front = state.frontmatter;
    return front === undefined ? body : body === "" ? front : `${front}\n\n${body}`;
  } finally {
    state = outer;
  }
}
