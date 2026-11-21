/**
 * Headless Antigravity CLI (`agy`) runner for factory pipeline steps.
 *
 * Mirrors `claude.ts`: runs `agy -p` inside `/workspace/repo` with
 * `--output-format stream-json --dangerously-skip-permissions`, writes the
 * stream-json transcript and stderr to `/workspace/.factory/`, and stages the
 * host OAuth token into `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`
 * for the duration of the command only.
 */
import { RESULT_FILE, shellQuote, splitLines } from "./claude.js";
import { SANDBOX_HOME } from "./opensandbox.js";
import { codepointCompare } from "./paths.js";

export { RESULT_FILE };
export const TRANSCRIPT_FILE = "/workspace/.factory/transcript.jsonl";
export const STDERR_FILE = "/workspace/.factory/agy-stderr.txt";
export const DEFAULT_AUTH_FILE = "/run/factory-agy-auth/antigravity-oauth-token";
export const SANDBOX_AUTH_STAGE = "/workspace/.factory/.agy-oauth-stage";
export const SANDBOX_AUTH_REL = ".gemini/antigravity-cli/antigravity-oauth-token";

export function resolveAuthFile(): string {
  return process.env.FACTORY_AGY_AUTH_FILE || DEFAULT_AUTH_FILE;
}

/** Shell command that runs `agy` headless in `/workspace/repo`; `resume` continues the sandbox's last conversation. */
export function command(prompt: string, model: string, effort?: string, resume = false): string {
  const args = [
    "agy",
    "-p",
    ...(resume ? ["--continue"] : []),
    prompt,
    "--model",
    model,
    ...(effort ? ["--effort", effort] : []),
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
  ];
  return `cd /workspace/repo && ${args.map(shellQuote).join(" ")} > ${TRANSCRIPT_FILE} 2> ${STDERR_FILE}`;
}

export function env(): Record<string, string> {
  return {
    FACTORY_RESULT_FILE: RESULT_FILE,
    HOME: SANDBOX_HOME,
    CI: "1",
  };
}

type Dict = Record<string, any>;

function events(transcript: string): Dict[] {
  const out: Dict[] = [];
  for (const line of splitLines(transcript)) {
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev !== null && typeof ev === "object" && !Array.isArray(ev)) out.push(ev as Dict);
  }
  return out;
}

/** Models named in an `agy --output-format stream-json` transcript. */
export function modelsUsed(transcript: string): string[] {
  const found: string[] = [];
  for (const ev of events(transcript)) {
    if (ev.event === "init" && typeof ev.init?.model === "string" && ev.init.model) {
      found.push(ev.init.model);
    }
  }
  return [...new Set(found)].sort(codepointCompare);
}

/** Final `result` event of an `agy` stream-json transcript, normalized to `{ subtype, result }`. */
export function finalResult(transcript: string): Dict | null {
  let last: Dict | null = null;
  for (const ev of events(transcript)) {
    if (ev.event === "result" && ev.result && typeof ev.result === "object") {
      last = {
        subtype: String(ev.result.status ?? ""),
        result: String(ev.result.response || ev.result.error || ""),
      };
    }
  }
  return last;
}
