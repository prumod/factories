/**
 * The hard core guardrails, as pure checks. No route a Worker chooses can bypass them: the engine runs
 * each one before it commits a move or an external effect that depends on it.
 *
 * Each check returns its violations; an empty list passes. Every check fails closed: a value it cannot
 * read is a violation, never a pass. The checks read facts only; the caller decides what to do with them.
 */
import { codepointCompare } from "./paths.js";

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Glob-to-RegExp compiler: `*` matches any text (`/` included), `?` matches one character, `[...]` matches a character class. */
export function fnmatchRegex(pat: string): RegExp {
  let out = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === "*") {
      out += String.raw`[\s\S]*`;
      while (pat[i + 1] === "*") i++;
    } else if (c === "?") {
      out += String.raw`[\s\S]`;
    } else if (c === "[") {
      let j = i + 1;
      if (pat[j] === "!") j++;
      if (pat[j] === "]") j++;
      while (j < pat.length && pat[j] !== "]") j++;
      if (j >= pat.length) {
        out += String.raw`\[`;
      } else {
        // Escape every backslash and bracket in the body, so a leading or inner `]` stays a set member.
        let stuff = pat.slice(i + 1, j).replaceAll(/[\\[\]]/g, String.raw`\$&`);
        if (stuff.startsWith("!")) stuff = "^" + stuff.slice(1);
        else if (stuff.startsWith("^")) stuff = "\\" + stuff;
        out += `[${stuff}]`;
        i = j;
      }
    } else {
      out += c.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);
    }
  }
  return new RegExp(`^(?:${out})$`, "u");
}

export function fnmatch(name: string, pat: string): boolean {
  return fnmatchRegex(pat).test(name);
}

/**
 * May the fix loop try again? Only while the attempts so far are under max_fix_attempts. At the limit the run
 * escalates, whatever the Worker asks for.
 */
export function fixAttemptsRemain(fixAttempts: number, maxFixAttempts: number): boolean {
  if (!isCount(fixAttempts) || !isCount(maxFixAttempts)) return false;
  return fixAttempts < maxFixAttempts;
}

/**
 * May one more send-back go to a Stage? Only while its count is under its rework_limit. A Stage with no limit is not capped
 * here; the run's max_fix_attempts still caps the fix loop.
 */
export function reworkRemains(reworkCount: number, reworkLimit: number | null): boolean {
  if (!isCount(reworkCount)) return false;
  if (reworkLimit === null) return true;
  if (!isCount(reworkLimit) || reworkLimit < 1) return false;
  return reworkCount < reworkLimit;
}

function isCount(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

/**
 * Verification evidence binds to the PR head: the verdict must name the head commit exactly. A verdict on
 * another commit, or one that names none, is refused.
 */
export function headBindingViolations(verdictSha: unknown, headSha: string): Array<string> {
  if (typeof headSha !== "string" || !COMMIT_SHA.test(headSha)) return ["the run has no head commit to verify"];
  if (verdictSha !== headSha) return [`verdict names ${String(verdictSha)}, head is ${headSha}`];
  return [];
}

/** What a run at a root `end` may do: deliver, or escalate because it has no change or no passing verdict on its head. */
export type DeliveryDecision =
  | { kind: "deliver" }
  | { kind: "no-change" }
  | { kind: "refused"; problems: Array<string> };

/**
 * The delivery guardrail, read from the run's head, base and verdict only: a change is a head commit other than the base,
 * and only a passing verdict bound to that head delivers it.
 */
export function deliveryDecision(run: {
  head_sha: string | null;
  base_sha?: string | null;
  verdict: { verdict?: unknown; commit_sha?: unknown } | null;
}): DeliveryDecision {
  const head = run.head_sha;
  if (head === null || head === run.base_sha) return { kind: "no-change" };
  const problems =
    run.verdict?.verdict === "pass"
      ? headBindingViolations(run.verdict.commit_sha, head)
      : ["no verify-role Stage passed on the head commit"];
  return problems.length > 0 ? { kind: "refused", problems } : { kind: "deliver" };
}

/**
 * Tamper checks. The factory's own findings count against the change whatever the verifier says, and the
 * verifier's tamper check must read exactly "clean".
 */
export function tamperViolations(factoryFindings: ReadonlyArray<string>, tamperCheck: unknown): Array<string> {
  const out = factoryFindings.map((f) => `factory: ${f}`);
  if (tamperCheck !== "clean")
    out.push(`verifier tamper check is ${JSON.stringify(tamperCheck) ?? "missing"}, not clean`);
  return out;
}

/**
 * Protected paths: the changed files that a protected pattern matches. Each file is reported once, in code point
 * order. No pattern protects nothing.
 */
export function protectedPathViolations(files: ReadonlyArray<string>, patterns: ReadonlyArray<string>): Array<string> {
  const bad = new Set(files.filter((f) => patterns.some((pat) => fnmatch(f, pat))));
  return [...bad].sort(codepointCompare);
}
