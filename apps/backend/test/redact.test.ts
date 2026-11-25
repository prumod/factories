import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { REDACTED, redactJson, Redactor } from "../src/redact.js";
import { REDACTION } from "./helpers.js";

const NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "FACTORY_SLACK_WEBHOOK_URL"];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  for (const n of NAMES) delete process.env[n];
});

afterEach(() => {
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
});

function count(s: string, sub: string): number {
  return s.split(sub).length - 1;
}

test("env values and patterns are redacted", () => {
  const oauth = "oauth-value-" + "x".repeat(24);
  const gh = "gho_" + "A1b2".repeat(8);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = oauth;
  const r = new Redactor(REDACTION);
  const out = r.text(`token=${oauth} other=${gh} keep=this`);
  expect(out).not.toContain(oauth);
  expect(out).not.toContain(gh);
  expect(count(out, REDACTED)).toBe(2);
  expect(out).toContain("keep=this");
});

test("short env values are ignored", () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "abc";
  expect(new Redactor(REDACTION).text("abc def")).toBe("abc def");
});

test("bytes redaction", () => {
  const value = "y".repeat(32);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = value;
  expect(new Redactor(REDACTION).bytes(Buffer.from(`a ${value} b`)).includes(Buffer.from(value))).toBe(false);
});

describe("gaps", () => {
  test("the policy file is read from an explicit path and rejects a policy without patterns", () => {
    expect(() => new Redactor("/nonexistent/redaction.yaml")).toThrow();
  });

  test("the definition's policy loads", () => {
    expect(new Redactor(REDACTION).patterns.length).toBeGreaterThan(0);
  });

  test("the authorization pattern is case-insensitive", () => {
    expect(new Redactor(REDACTION).text("AUTHORIZATION: Bearer abc")).toBe(REDACTED);
  });
});

// Expected values come from running orchestrator/redact.py (`python3 -I`) on the same inputs.
// Bytes cases are hex strings.
interface Case {
  name: string;
  env: Record<string, string>;
  kind: "text" | "bytes" | "policy"; // "policy": text redacted with CUSTOM_POLICY
  input: string;
  expected: string;
}
const CUSTOM_POLICY = String.raw`kind: redaction
env_values:
  - FACTORY_GITHUB_TOKEN
patterns:
  - "(?i)secret\\d+"
  - "foo.bar"
  - "\\bcat\\b"
  - "[\\w-]+@x$"
  - "(?s)<a.b>"
  - "tab[\\s]end"
`;
const PARITY: Array<Case> = [
  {
    "name": String.raw`custom policy: unicode digits match \d`,
    "env": {},
    "kind": "policy",
    "input": "secret\u0663\u0664 SECRET12 secret",
    "expected": "[REDACTED] [REDACTED] secret"
  },
  {
    "name": "custom policy: dot excludes only newline",
    "env": {},
    "kind": "policy",
    "input": "foo\rbar foo\u2028bar foo\nbar foo!bar",
    "expected": "[REDACTED] [REDACTED] foo\nbar [REDACTED]"
  },
  {
    "name": "custom policy: word boundary is unicode aware",
    "env": {},
    "kind": "policy",
    "input": "cat caf\u00e9 cat\u00e9 \u00e9cat cat_ cat.",
    "expected": "[REDACTED] caf\u00e9 cat\u00e9 \u00e9cat cat_ [REDACTED]."
  },
  {
    "name": "custom policy: dollar matches before a trailing newline",
    "env": {},
    "kind": "policy",
    "input": "me-1@x\nme-2@x\nz",
    "expected": "me-1@x\nme-2@x\nz"
  },
  {
    "name": "custom policy: dollar at the very end",
    "env": {},
    "kind": "policy",
    "input": "end me@x",
    "expected": "end [REDACTED]"
  },
  {
    "name": "custom policy: dotall flag",
    "env": {},
    "kind": "policy",
    "input": "<a\nb> <a.b>",
    "expected": "[REDACTED] [REDACTED]"
  },
  {
    "name": "custom policy: class with whitespace escape",
    "env": {},
    "kind": "policy",
    "input": "tab\u001cend tab\ufeffend tab\u3000end tab end",
    "expected": "[REDACTED] tab\ufeffend [REDACTED] [REDACTED]"
  },
  {
    "name": "empty input, no env",
    "env": {},
    "kind": "text",
    "input": "",
    "expected": ""
  },
  {
    "name": "empty input, env set",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "text",
    "input": "",
    "expected": ""
  },
  {
    "name": "no secrets present",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "text",
    "input": "nothing to see here",
    "expected": "nothing to see here"
  },
  {
    "name": "env value and github pattern (python test)",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "text",
    "input": "token=oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx other=gho_A1b2A1b2A1b2A1b2A1b2A1b2A1b2A1b2 keep=this",
    "expected": "token=[REDACTED] other=[REDACTED] keep=this"
  },
  {
    "name": "env value repeated",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "text",
    "input": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxxoauth-value-xxxxxxxxxxxxxxxxxxxxxxxx and oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx",
    "expected": "[REDACTED][REDACTED] and [REDACTED]"
  },
  {
    "name": "same value in two variables",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx",
      "FACTORY_SLACK_WEBHOOK_URL": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "text",
    "input": "a oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx b",
    "expected": "a [REDACTED] b"
  },
  {
    "name": "short env value ignored (python test)",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "abc"
    },
    "kind": "text",
    "input": "abc def",
    "expected": "abc def"
  },
  {
    "name": "seven characters ignored",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "abcdefg"
    },
    "kind": "text",
    "input": "abcdefg abcdefgh",
    "expected": "abcdefg abcdefgh"
  },
  {
    "name": "eight characters redacted",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "abcdefgh"
    },
    "kind": "text",
    "input": "abcdefg abcdefgh",
    "expected": "abcdefg [REDACTED]"
  },
  {
    "name": "overlapping values: longer value wins",
    "env": {
      "FACTORY_SLACK_WEBHOOK_URL": "abcdefgh",
      "CLAUDE_CODE_OAUTH_TOKEN": "abcdefgh12345678"
    },
    "kind": "text",
    "input": "x abcdefgh12345678 y abcdefgh z",
    "expected": "x [REDACTED] y [REDACTED] z"
  },
  {
    "name": "overlapping values: second is a suffix of the first",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "secret-AAAA-1111",
      "FACTORY_SLACK_WEBHOOK_URL": "AAAA-1111-tail"
    },
    "kind": "text",
    "input": "secret-AAAA-1111-tail",
    "expected": "[REDACTED]-tail"
  },
  {
    "name": "adjacent secrets",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx",
      "FACTORY_SLACK_WEBHOOK_URL": "gh-token-12345678"
    },
    "kind": "text",
    "input": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxxgh-token-12345678",
    "expected": "[REDACTED][REDACTED]"
  },
  {
    "name": "four astral characters are 4 code points: ignored",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00"
    },
    "kind": "text",
    "input": "\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00 end",
    "expected": "\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00 end"
  },
  {
    "name": "eight astral characters redacted",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00"
    },
    "kind": "text",
    "input": "a \ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00 b",
    "expected": "a [REDACTED] b"
  },
  {
    "name": "seven accented characters ignored",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9"
    },
    "kind": "text",
    "input": "\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9",
    "expected": "\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9"
  },
  {
    "name": "unicode secret in unicode text",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "p\u00e4ssw\u00f6rd-s\u00e9cret"
    },
    "kind": "text",
    "input": "caf\u00e9 p\u00e4ssw\u00f6rd-s\u00e9cret \u65e5\u672c\u8a9e \ud83d\ude00",
    "expected": "caf\u00e9 [REDACTED] \u65e5\u672c\u8a9e \ud83d\ude00"
  },
  {
    "name": "regex metacharacters in a secret",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "a.b*c+d?e[f](g)|h^$"
    },
    "kind": "text",
    "input": "x a.b*c+d?e[f](g)|h^$ y aXb*c+d?e[f](g)|h^$",
    "expected": "x [REDACTED] y aXb*c+d?e[f](g)|h^$"
  },
  {
    "name": "replacement tokens in a secret",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "$&$&$&$&$&",
      "FACTORY_SLACK_WEBHOOK_URL": "$1$1$1$1$1$1"
    },
    "kind": "text",
    "input": "a $&$&$&$&$& b $1$1$1$1$1$1 c",
    "expected": "a [REDACTED] b [REDACTED] c"
  },
  {
    "name": "slack webhook from env and pattern",
    "env": {
      "FACTORY_SLACK_WEBHOOK_URL": "https://hooks.slack.com/services/T0/B0/abc"
    },
    "kind": "text",
    "input": "post to https://hooks.slack.com/services/T0/B0/abc or https://hooks.slack.com/services/T1/B1/zzz",
    "expected": "post to [REDACTED] or [REDACTED]"
  },
  {
    "name": "anthropic key pattern",
    "env": {},
    "kind": "text",
    "input": "key sk-ant-api03-abcDEF_123-xyz end",
    "expected": "key [REDACTED] end"
  },
  {
    "name": "anthropic key too short",
    "env": {},
    "kind": "text",
    "input": "key sk-ant-short end",
    "expected": "key sk-ant-short end"
  },
  {
    "name": "github token kinds",
    "env": {},
    "kind": "text",
    "input": "ghp_aaaaaaaaaaaaaaaaaaaa ghu_BBBBBBBBBBBBBBBBBBBBBBBBB ghs_11111111111111111111 ghr_zzzzzzzzzzzzzzzzzzzz gho_qqqqqqqqqqqqqqqqqqq",
    "expected": "[REDACTED] [REDACTED] [REDACTED] [REDACTED] gho_qqqqqqqqqqqqqqqqqqq"
  },
  {
    "name": "fine-grained pat",
    "env": {},
    "kind": "text",
    "input": "github_pat_A1_A1_A1_A1_A1_A1_A1_A1_A1_A1_ tail",
    "expected": "[REDACTED] tail"
  },
  {
    "name": "authorization header variants",
    "env": {},
    "kind": "text",
    "input": "Authorization: Bearer abc.def-ghi\nAUTHORIZATION:  token   xyz123\nauthorization:basic dXNlcjpwYXNz=\nAuthorization: Bearer",
    "expected": "[REDACTED]\n[REDACTED]\n[REDACTED]\nAuthorization: Bearer"
  },
  {
    "name": "authorization header stops at a non-token character",
    "env": {},
    "kind": "text",
    "input": "Authorization: Bearer abc def",
    "expected": "[REDACTED] def"
  },
  {
    "name": "authorization header with unicode after the token",
    "env": {},
    "kind": "text",
    "input": "Authorization: Bearer abc\u00e9def",
    "expected": "[REDACTED]\u00e9def"
  },
  {
    "name": "authorization header with a long-s character",
    "env": {},
    "kind": "text",
    "input": "Authorization: Bearer abc\u017f def",
    "expected": "[REDACTED] def"
  },
  {
    "name": "authorization header with a kelvin sign",
    "env": {},
    "kind": "text",
    "input": "AUTHORIZATION: bearer \u212aey",
    "expected": "[REDACTED]"
  },
  {
    "name": "authorization header with unicode whitespace",
    "env": {},
    "kind": "text",
    "input": "Authorization:\u001c\u001cBearer\u001ctok1 Authorization:\ufeffBearer tok2 Authorization:\u3000Bearer\u2003tok3",
    "expected": "[REDACTED] Authorization:\ufeffBearer tok2 [REDACTED]"
  },
  {
    "name": "pattern across lines",
    "env": {},
    "kind": "text",
    "input": "a\nsk-ant-kkkkkkkkkkkk\nb",
    "expected": "a\n[REDACTED]\nb"
  },
  {
    "name": "env value and pattern overlap",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-mmmmmmmmmmmmmmmmmmmm"
    },
    "kind": "text",
    "input": "sk-ant-mmmmmmmmmmmmmmmmmmmm and sk-ant-mmmmmmmmmmmmmmmmmmmmmmmmmmmmmm",
    "expected": "[REDACTED] and [REDACTED]mmmmmmmmmm"
  },
  {
    "name": "empty bytes",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "bytes",
    "input": "",
    "expected": ""
  },
  {
    "name": "bytes redaction (python test)",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"
    },
    "kind": "bytes",
    "input": "612079797979797979797979797979797979797979797979797979797979797979792062",
    "expected": "61205b52454441435445445d2062"
  },
  {
    "name": "bytes: pattern in valid utf-8",
    "env": {},
    "kind": "bytes",
    "input": "736b2d616e742d6b6b6b6b6b6b6b6b6b6b6b6b20c3a9",
    "expected": "5b52454441435445445d20c3a9"
  },
  {
    "name": "bytes: leading BOM is kept",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "bytes",
    "input": "efbbbf6f617574682d76616c75652d787878787878787878787878787878787878787878787878207461696c",
    "expected": "efbbbf5b52454441435445445d207461696c"
  },
  {
    "name": "bytes: invalid utf-8 redacts env values only",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "bytes",
    "input": "fffe206f617574682d76616c75652d78787878787878787878787878787878787878787878787820736b2d616e742d6b6b6b6b6b6b6b6b6b6b6b6b",
    "expected": "fffe205b52454441435445445d20736b2d616e742d6b6b6b6b6b6b6b6b6b6b6b6b"
  },
  {
    "name": "bytes: invalid utf-8, overlapping values",
    "env": {
      "FACTORY_SLACK_WEBHOOK_URL": "abcdefgh",
      "CLAUDE_CODE_OAUTH_TOKEN": "abcdefgh12345678"
    },
    "kind": "bytes",
    "input": "80206162636465666768313233343536373820616263646566676820c3",
    "expected": "80205b52454441435445445d205b52454441435445445d20c3"
  },
  {
    "name": "bytes: truncated multi-byte sequence",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "bytes",
    "input": "6f617574682d76616c75652d787878787878787878787878787878787878787878787878e282",
    "expected": "5b52454441435445445de282"
  },
  {
    "name": "bytes: unicode secret in invalid utf-8",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "p\u00e4ssw\u00f6rd-s\u00e9cret"
    },
    "kind": "bytes",
    "input": "ff2070c3a4737377c3b672642d73c3a96372657420ff",
    "expected": "ff205b52454441435445445d20ff"
  },
  {
    "name": "bytes: surrogate bytes are invalid utf-8",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "oauth-value-xxxxxxxxxxxxxxxxxxxxxxxx"
    },
    "kind": "bytes",
    "input": "eda080206f617574682d76616c75652d787878787878787878787878787878787878787878787878",
    "expected": "eda080205b52454441435445445d"
  },
  {
    "name": "bytes: astral secret ignored when short",
    "env": {
      "CLAUDE_CODE_OAUTH_TOKEN": "\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00"
    },
    "kind": "bytes",
    "input": "f09f9880f09f9880f09f9880f09f9880ff",
    "expected": "f09f9880f09f9880f09f9880f09f9880ff"
  }
];

describe("matches the Python redactor", () => {
  test.each(PARITY.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    Object.assign(process.env, c.env);
    let r: Redactor;
    if (c.kind === "policy") {
      const dir = mkdtempSync(join(tmpdir(), "redact-"));
      const path = join(dir, "policy.yaml");
      writeFileSync(path, CUSTOM_POLICY);
      r = new Redactor(path);
      rmSync(dir, { recursive: true });
    } else {
      r = new Redactor(REDACTION);
    }
    if (c.kind !== "bytes") {
      expect(r.text(c.input)).toBe(c.expected);
    } else {
      expect(r.bytes(Buffer.from(c.input, "hex")).toString("hex")).toBe(c.expected);
    }
  });
});

test("redactJson redacts every string of a value, keys too, even when a pattern eats a quote or a backslash", () => {
  // A pattern that runs to the end of the string: on the escaped JSON text it would remove the closing quote.
  const redact = (s: string) => s.replace(/secret.*$/s, REDACTED);
  const value = { summary: String.raw`the secret is "x" \ y`, nested: [1, null, true, { "secret-key": "ok" }] };
  expect(redactJson(value, redact)).toEqual({ summary: `the ${REDACTED}`, nested: [1, null, true, { [REDACTED]: "ok" }] });
  expect(() => JSON.parse(redact(JSON.stringify(value)))).toThrow();
});
