/** Redaction of secret values from everything the factory stores or posts. */
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

export const REDACTED = "[REDACTED]";

// Python's str.isspace() characters, as the content of a regex character class.
export const PY_SPACE = String.raw`\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
// Python's \w for str patterns: alphanumeric (L*, N*) and underscore.
const PY_WORD = String.raw`\p{L}\p{N}_`;
const PY_BOUNDARY = `(?:(?<=[${PY_WORD}])(?![${PY_WORD}])|(?<![${PY_WORD}])(?=[${PY_WORD}]))`;

/**
 * Compile a regex written for Python's `re` (str patterns) into a JS RegExp that matches the
 * same text. Translates the leading inline flag group `(?i)` / `(?s)`, `\w \s \d \b` (Unicode
 * aware in Python, ASCII in JS), `.` (Python excludes only \n) and `$` (Python also matches
 * before a trailing \n). Python-only syntax that is not translated (`(?m)`, `\B`, `\A`, `(?P<n>`)
 * makes RegExp or this function throw, so an unsupported policy pattern fails loudly.
 */
export function pythonRegex(pattern: string, extraFlags = ""): RegExp {
  const flags = new Set(extraFlags);
  const m = /^\(\?([a-z]+)\)/.exec(pattern);
  let src = pattern;
  if (m) {
    for (const f of m[1]!) {
      if (f !== "i" && f !== "s")
        throw new Error(`unsupported inline regex flag (?${f}) in pattern ${JSON.stringify(pattern)}`);
      flags.add(f);
    }
    src = pattern.slice(m[0].length);
  }
  const dotAll = flags.has("s");
  let out = "";
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") {
      const n = src[++i];
      if (n === undefined) throw new Error(`trailing backslash in pattern ${JSON.stringify(pattern)}`);
      if (n === "w") out += inClass ? PY_WORD : `[${PY_WORD}]`;
      else if (n === "s") out += inClass ? PY_SPACE : `[${PY_SPACE}]`;
      else if (n === "d") out += String.raw`\p{Nd}`;
      else if (n === "b") out += inClass ? String.raw`\x08` : PY_BOUNDARY;
      else if (n === "W" || n === "S" || n === "D" || n === "B") {
        if (inClass || n === "B") throw new Error(`unsupported \\${n} in pattern ${JSON.stringify(pattern)}`);
        out += n === "W" ? `[^${PY_WORD}]` : n === "S" ? `[^${PY_SPACE}]` : String.raw`\P{Nd}`;
      } else out += "\\" + n;
    } else if (inClass) {
      if (c === "]") inClass = false;
      out += c;
    } else if (c === "[") {
      inClass = true;
      out += c;
      if (src[i + 1] === "^") out += src[++i];
      if (src[i + 1] === "]") {
        out += String.raw`\]`;
        i++;
      }
    } else if (c === ".") out += dotAll ? String.raw`[\s\S]` : String.raw`[^\n]`;
    else if (c === "$") out += String.raw`(?=\n?$)`;
    else out += c;
  }
  flags.add("u");
  return new RegExp(out, [...flags].join(""));
}

/** Python's len(str) counts code points; JS counts UTF-16 units. */
function codePoints(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function replaceBytes(b: Buffer, from: Buffer, to: Buffer): Buffer {
  // latin1 maps every byte to one character and back, so a string replace is a byte replace.
  return Buffer.from(b.toString("latin1").replaceAll(from.toString("latin1"), to.toString("latin1")), "latin1");
}

const DEFAULT_REDACTION = {
  env_values: ["CLAUDE_CODE_OAUTH_TOKEN", "FACTORY_SLACK_WEBHOOK_URL"],
  patterns: [
    "sk-ant-[A-Za-z0-9_-]{10,}",
    "gh[pousr]_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    String.raw`https://hooks\.slack\.com/services/[A-Za-z0-9/]+`,
    String.raw`(?i)authorization:\s*(bearer|token|basic)\s+[A-Za-z0-9._~+/=-]+`,
  ],
};

export class Redactor {
  readonly envNames: Array<string>;
  readonly patterns: Array<RegExp>;

  /** `extra`: secret values that are not in the environment, like files the deployment mounts. */
  /** `policyPath`: the definition's policies/redaction.yaml. */
  constructor(
    path: string | null,
    private readonly extra: Array<string> = [],
  ) {
    const policy =
      path === null
        ? DEFAULT_REDACTION
        : (parseYaml(readFileSync(path, "utf8")) as { env_values?: Array<string>; patterns?: Array<string> });
    if (!Array.isArray(policy?.env_values) || !Array.isArray(policy?.patterns)) {
      throw new Error(`${path}: redaction policy needs env_values and patterns`);
    }
    this.envNames = policy.env_values;
    this.patterns = policy.patterns.map((p) => pythonRegex(p, "g"));
  }

  /** The secret values currently in the environment and the extra ones (8+ characters), longest first. */
  values(): Array<string> {
    const vals = [...this.envNames.map((n) => process.env[n] ?? ""), ...this.extra];
    return [...new Set(vals.filter((v) => codePoints(v) >= 8))].sort((a, b) => codePoints(b) - codePoints(a));
  }

  text(s: string): string {
    for (const v of this.values()) s = s.replaceAll(v, REDACTED);
    for (const p of this.patterns) s = s.replace(p, REDACTED);
    return s;
  }

  bytes(b: Uint8Array): Buffer {
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    let decoded: string;
    try {
      // ignoreBOM keeps a leading BOM in the text, as Python's utf-8 decode does.
      decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } catch {
      let out = buf;
      for (const v of this.values()) out = replaceBytes(out, Buffer.from(v), Buffer.from(REDACTED));
      return out;
    }
    return Buffer.from(this.text(decoded), "utf8");
  }
}

/**
 * A stored JSON value with every string in it (keys too) passed through `redact`. It walks the parsed
 * value, so a pattern that removes a quote or a backslash cannot break the JSON.
 */
export function redactJson(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactJson(v, redact));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), redactJson(v, redact)]));
  return value;
}

/**
 * An intake ticket with every text it holds passed through `redact`, for storing it: its title, body, author and labels,
 * and each comment's body and author. The other fields (refs, URLs, numbers, comment ids and timestamps) keep their
 * values, so the ticket keeps its shape and its lookups.
 */
export function redactTicket<
  T extends {
    title: string;
    body: string;
    author: string;
    labels: ReadonlyArray<string>;
    comments: ReadonlyArray<{ body: string; author: string }>;
  },
>(t: T, redact: (text: string) => string): T {
  return {
    ...t,
    title: redact(t.title),
    body: redact(t.body),
    author: redact(t.author),
    labels: t.labels.map((label) => redact(label)),
    comments: t.comments.map((c) => ({ ...c, body: redact(c.body), author: redact(c.author) })),
  };
}
