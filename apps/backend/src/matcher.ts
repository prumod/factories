export interface Matcher {
  in: ReadonlyArray<string>;
  notIn: ReadonlyArray<string>;
}

export interface MatcherOptions {
  ignoreCase?: boolean;
}

const OPERATORS = new Set(["in", "not_in"]);

export const UNRESTRICTED: Matcher = { in: [], notIn: [] };

const strings = (value: unknown): value is Array<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");

const folded = (values: ReadonlyArray<string>, { ignoreCase }: MatcherOptions): ReadonlyArray<string> =>
  ignoreCase ? values.map((value) => value.toLowerCase()) : values;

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

export function matcherOf(value: unknown, options: MatcherOptions = {}): Matcher {
  const parsed = parseMatcher(value, options);
  return "matcher" in parsed ? parsed.matcher : UNRESTRICTED;
}

export function allowsValue(matcher: Matcher, value: string, { ignoreCase }: MatcherOptions = {}): boolean {
  const candidate = ignoreCase ? value.toLowerCase() : value;
  return (matcher.in.length === 0 || matcher.in.includes(candidate)) && !matcher.notIn.includes(candidate);
}
