/**
 * Automation filter matchers. A filter key takes a plain list (shorthand for `in`) or `{in, not_in}`: within a field,
 * `in` matches any listed value and `not_in` excludes any listed value. An absent, null or empty matcher restricts
 * nothing.
 *
 * GitHub logins and `owner/repo` names are case-insensitive, so the matcher of such a field is read with
 * `{ ignoreCase: true }`: its values are lower-cased, a value in both lists is found whatever its case, and
 * `allowsValue` is called with the same option.
 */

export interface Matcher {
  in: ReadonlyArray<string>;
  notIn: ReadonlyArray<string>;
}

export interface MatcherOptions {
  /** Compare values without regard to case: for GitHub logins and repository names. */
  ignoreCase?: boolean;
}

const OPERATORS = new Set(["in", "not_in"]);

export const UNRESTRICTED: Matcher = { in: [], notIn: [] };

const strings = (value: unknown): value is Array<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");

const folded = (values: ReadonlyArray<string>, { ignoreCase }: MatcherOptions): ReadonlyArray<string> =>
  ignoreCase ? values.map((value) => value.toLowerCase()) : values;

/** The matcher a filter value declares, or the reason it is not one. */
export function parseMatcher(value: unknown, options: MatcherOptions = {}): { matcher: Matcher } | { problem: string } {
  if (value === undefined || value === null) return { matcher: UNRESTRICTED };
  if (Array.isArray(value))
    return strings(value) ? { matcher: { in: folded(value, options), notIn: [] } } : { problem: "shape" };
  if (typeof value !== "object") return { problem: "shape" };
  const entries = Object.entries(value);
  const unknown = entries.find(([key]) => !OPERATORS.has(key));
  if (unknown !== undefined) return { problem: `unknown operator '${unknown[0]}'` };
  const fields = new Map<string, unknown>(entries);
  const included = fields.get("in") ?? [];
  const excluded = fields.get("not_in") ?? [];
  if (!strings(included) || !strings(excluded)) return { problem: "shape" };
  const [includedValues, excludedValues] = [folded(included, options), folded(excluded, options)];
  const both = includedValues.find((item) => excludedValues.includes(item));
  return both === undefined
    ? { matcher: { in: includedValues, notIn: excludedValues } }
    : { problem: `'${both}' is in both in and not_in` };
}

/** The matcher of a filter value an earlier load already checked. */
export function matcherOf(value: unknown, options: MatcherOptions = {}): Matcher {
  const parsed = parseMatcher(value, options);
  return "matcher" in parsed ? parsed.matcher : UNRESTRICTED;
}

/** Whether a field that holds one value (a comment's author, a repository) passes the matcher. */
export function allowsValue(matcher: Matcher, value: string, { ignoreCase }: MatcherOptions = {}): boolean {
  const candidate = ignoreCase ? value.toLowerCase() : value;
  return (matcher.in.length === 0 || matcher.in.includes(candidate)) && !matcher.notIn.includes(candidate);
}
