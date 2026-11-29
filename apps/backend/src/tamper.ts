/**
 * Deterministic test-tamper findings for a diff between two commits.
 *
 * The verifier agent also judges tampering; these findings are facts it must honour:
 * any finding forces tamper_check "suspicious" and a failing verdict.
 */

import { PY_SPACE, pythonRegex } from "./redact.js";

const TEST_PATH = pythonRegex(
  String.raw`(^|/)(tests?|__tests__|spec|e2e)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)test_[^/]+\.py$|_test\.(py|go|rb)$`,
);
const TEST_DECL = pythonRegex(String.raw`\b(test|it|describe|suite)\s*\(|\bdef\s+test_|\bfunc\s+Test`);
const SKIP = pythonRegex(
  String.raw`\.(skip|todo|only)\s*\(|\b(xit|xdescribe|xtest)\s*\(|\{\s*skip\s*:|\bskip\s*:\s*(true|['"])|@pytest\.mark\.(skip|xfail)|pytest\.skip\(|\bt\.Skip\(|\.skip\b`,
);
const ASSERTION = pythonRegex(
  String.raw`\bassert\w*\b|\bexpect\s*\(|\.(toBe|toEqual|equal|strictEqual|deepEqual)\s*\(`,
);
const TEST_CONFIG = pythonRegex(
  String.raw`(^|/)(package\.json|jest\.config\.[a-z]+|vitest\.config\.[a-z]+|pytest\.ini|setup\.cfg|tox\.ini|\.mocharc[^/]*)$`,
);
const TEST_SCRIPT = pythonRegex(String.raw`"test"\s*:`);
const COMMENTED_OUT = pythonRegex(String.raw`^\s*(//|#)\s*(test|it|describe|assert|expect)\b`);

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** Line breaks Python's str.splitlines() accepts beyond "\r\n", "\n" and "\r". Kept out of a regex literal (no-control-regex). */
const PY_EXTRA_LINE_BREAKS = ["\v", "\f", "\u001c", "\u001d", "\u001e", "\u0085", "\u2028", "\u2029"];

/** Python's str.splitlines(): splits on more than \n and drops a trailing empty line. */
function splitLines(s: string): Array<string> {
  let normalized = s.replaceAll(/\r\n|\r/g, "\n");
  for (const lineBreak of PY_EXTRA_LINE_BREAKS) normalized = normalized.replaceAll(lineBreak, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

// Python's str.strip() strips str.isspace() characters, which differ from JS trim() at a few code points.
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

/** body.strip()[:120] by code points, as Python slices. */
function excerpt(body: string): string {
  return Array.from(body.replaceAll(PY_STRIP, "")).slice(0, 120).join("");
}

/**
 * nameStatus: (status, path) pairs from `git diff --name-status`; diffText: `git diff -U0`.
 */
export function findings(nameStatus: ReadonlyArray<readonly [string, string]>, diffText: string): Array<string> {
  const out: Array<string> = [];
  for (const [status, path] of nameStatus) {
    if (status.startsWith("D") && isTestPath(path)) out.push(`deleted test file ${path}`);
    if (status.startsWith("R") && isTestPath(path)) out.push(`renamed or moved test file ${path}`);
  }
  let current: string | null = null;
  for (const line of splitLines(diffText)) {
    if (line.startsWith("+++ ")) {
      current = line.startsWith("+++ b/") ? line.slice(6) : null;
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (current === null) continue;
    if (line.startsWith("-") && !line.startsWith("---")) {
      const body = line.slice(1);
      if (isTestPath(current)) {
        if (TEST_DECL.test(body)) {
          out.push(`removed or edited a test declaration in ${current}: ${excerpt(body)}`);
        } else if (ASSERTION.test(body)) {
          out.push(`removed or edited an assertion in ${current}: ${excerpt(body)}`);
        }
      }
      if (TEST_CONFIG.test(current) && TEST_SCRIPT.test(body)) {
        out.push(`changed the test script in ${current}: ${excerpt(body)}`);
      }
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      const body = line.slice(1);
      if (isTestPath(current) && SKIP.test(body)) {
        out.push(`skipped or disabled a test in ${current}: ${excerpt(body)}`);
      }
      if (isTestPath(current) && COMMENTED_OUT.test(body)) {
        out.push(`commented out test code in ${current}: ${excerpt(body)}`);
      }
    }
  }
  // Deleted files diff against /dev/null, so their lines never reach the checks above.
  return [...new Set(out)];
}
