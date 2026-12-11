/**
 * Headless Antigravity CLI (`agy`) runner for factory pipeline steps.
 *
 * Mirrors `claude.ts`: runs `agy -p` inside `/workspace/repo` with
 * `--output-format stream-json --dangerously-skip-permissions`, writes the
 * stream-json transcript and stderr to `/workspace/.factory/`, and stages the
 * host OAuth token into `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`
 * for the duration of the command only.
 */
import { RESULT_FILE, shellQuote } from "./claude.js";
import { SANDBOX_HOME } from "./opensandbox.js";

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
    ...(model === "" ? [] : ["--model", model]),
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
