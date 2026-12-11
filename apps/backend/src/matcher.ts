/**
 * Automation filter matchers. A filter key takes a plain list (shorthand for `in`) or `{in, not_in}`: within a field,
 * `in` matches any listed value and `not_in` excludes any listed value. An absent, null or empty matcher restricts
 * nothing.
 */

export interface Matcher {
  in: ReadonlyArray<string>;
  notIn: ReadonlyArray<string>;
}

const OPERATORS = new Set(["in", "not_in"]);

export const UNRESTRICTED: Matcher = { in: [], notIn: [] };

const strings = (value: unknown): value is Array<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");

/** The matcher a filter value declares, or the reason it is not one. */
export function parseMatcher(value: unknown): { matcher: Matcher } | { problem: string } {
  if (value === undefined || value === null) return { matcher: UNRESTRICTED };
  if (Array.isArray(value)) return strings(value) ? { matcher: { in: value, notIn: [] } } : { problem: "shape" };
  if (typeof value !== "object") return { problem: "shape" };
  const entries = Object.entries(value);
  const unknown = entries.find(([key]) => !OPERATORS.has(key));
  if (unknown !== undefined) return { problem: `unknown operator '${unknown[0]}'` };
  const fields = new Map<string, unknown>(entries);
  const included = fields.get("in") ?? [];
  const excluded = fields.get("not_in") ?? [];
  if (!strings(included) || !strings(excluded)) return { problem: "shape" };
  const both = included.find((item) => excluded.includes(item));
  return both === undefined
    ? { matcher: { in: included, notIn: excluded } }
    : { problem: `'${both}' is in both in and not_in` };
}

/** The matcher of a filter value an earlier load already checked. */
export function matcherOf(value: unknown): Matcher {
  const parsed = parseMatcher(value);
  return "matcher" in parsed ? parsed.matcher : UNRESTRICTED;
}

/** Whether a field that holds one value (a comment's author, a repository) passes the matcher. */
export function allowsValue(matcher: Matcher, value: string): boolean {
  return (matcher.in.length === 0 || matcher.in.includes(value)) && !matcher.notIn.includes(value);
}
