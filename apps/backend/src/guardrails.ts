import { codepointCompare } from "./paths.js";

const COMMIT_SHA = /^[0-9a-f]{40}$/;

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

export function fixAttemptsRemain(fixAttempts: number, maxFixAttempts: number): boolean {
  if (!isCount(fixAttempts) || !isCount(maxFixAttempts)) return false;
  return fixAttempts < maxFixAttempts;
}

export function reworkRemains(reworkCount: number, reworkLimit: number | null): boolean {
  if (!isCount(reworkCount)) return false;
  if (reworkLimit === null) return true;
  if (!isCount(reworkLimit) || reworkLimit < 1) return false;
  return reworkCount < reworkLimit;
}

function isCount(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

export function headBindingViolations(verdictSha: unknown, headSha: string): Array<string> {
  if (typeof headSha !== "string" || !COMMIT_SHA.test(headSha)) return ["the run has no head commit to verify"];
  if (verdictSha !== headSha) return [`verdict names ${String(verdictSha)}, head is ${headSha}`];
  return [];
}

export function tamperViolations(factoryFindings: ReadonlyArray<string>, tamperCheck: unknown): Array<string> {
  const out = factoryFindings.map((f) => `factory: ${f}`);
  if (tamperCheck !== "clean")
    out.push(`verifier tamper check is ${JSON.stringify(tamperCheck) ?? "missing"}, not clean`);
  return out;
}

export function protectedPathViolations(files: ReadonlyArray<string>, patterns: ReadonlyArray<string>): Array<string> {
  const bad = new Set(files.filter((f) => patterns.some((pat) => fnmatch(f, pat))));
  return [...bad].sort(codepointCompare);
}
