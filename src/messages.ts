/**
 * The messages the factory posts, and the values each can use.
 *
 * The wording lives in the definition: messages/<name>.md, with {{placeholder}} markers.
 * The core only names the messages and fills in the markers. No dependencies:
 * src/validate.ts imports this module.
 */

/** message name -> the placeholders its file may use */
export const MESSAGES: Readonly<Record<string, readonly string[]>> = {
  "triage-task": ["instruction"],
  deliverable: ["run_id", "deliverable", "verification"],
  "needs-info": ["run_id", "questions"],
  "plan-approval": ["run_id", "risk", "risk_reason", "plan"],
  "pr-opened": ["run_id", "pr_url"],
  escalated: ["run_id", "reason"],
  rejected: ["run_id", "reason"],
};

const PLACEHOLDER_SOURCE = String.raw`\{\{\s*([a-z_]+)\s*\}\}`;

function allowed(name: string): readonly string[] {
  const names = MESSAGES[name];
  if (names === undefined || !Object.hasOwn(MESSAGES, name)) throw new Error(`unknown message: ${name}`);
  return names;
}

/** Placeholders in `text` that message `name` does not offer. */
export function unknownPlaceholders(name: string, text: string): string[] {
  const ok = allowed(name);
  const found = new Set<string>();
  for (const m of text.matchAll(new RegExp(PLACEHOLDER_SOURCE, "g"))) {
    if (!ok.includes(m[1]!)) found.add(m[1]!);
  }
  return [...found].sort();
}

export function render(name: string, text: string, values: Record<string, unknown>): string {
  const bad = unknownPlaceholders(name, text);
  if (bad.length > 0) throw new Error(`message ${name} uses unknown placeholders: ${bad.join(", ")}`);
  return text
    .replace(new RegExp(PLACEHOLDER_SOURCE, "g"), (_all, key: string) => {
      if (!Object.hasOwn(values, key)) throw new Error(`missing value for placeholder ${key}`);
      return String(values[key]);
    })
    .trim();
}
