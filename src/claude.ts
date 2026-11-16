/**
 * Headless Claude Code on the subscription login (orchestrator/claude.py).
 *
 * The sandbox receives the subscription token only as CLAUDE_CODE_OAUTH_TOKEN in the
 * environment of the one command that runs Claude. ANTHROPIC_API_KEY is never set,
 * and --bare is not used because it ignores the token.
 */
import { SANDBOX_HOME } from "./opensandbox.js";
import { codepointCompare } from "./paths.js";

export const RESULT_FILE = "/workspace/.factory/result.json";
export const TRANSCRIPT_FILE = "/workspace/.factory/transcript.jsonl";
export const STDERR_FILE = "/workspace/.factory/claude-stderr.txt";

/** Python's shlex.quote. */
export function shellQuote(s: string): string {
  if (s === "") return "''";
  if (!/[^\w@%+=:,./-]/.test(s)) return s;
  return "'" + s.replaceAll("'", `'"'"'`) + "'";
}

/** Shell command that runs Claude Code headless in /workspace/repo. */
export function command(prompt: string, model: string, maxTurns = 80): string {
  const args = [
    "claude", "-p", prompt,
    "--model", model,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "bypassPermissions",
    "--max-turns", String(maxTurns),
  ];
  return `unset ANTHROPIC_API_KEY; cd /workspace/repo && ${args.map(shellQuote).join(" ")} > ${TRANSCRIPT_FILE} 2> ${STDERR_FILE}`;
}

export function env(oauthTokenValue: string): Record<string, string> {
  return {
    CLAUDE_CODE_OAUTH_TOKEN: oauthTokenValue,
    SUPERPLANE_RESULT_FILE: RESULT_FILE,
    HOME: SANDBOX_HOME,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CI: "1",
  };
}

/** The agent's prompt (agent.md body) plus the step protocol: which skill, where inputs and result go. */
export function prompt(agentPrompt: string, skill: string, extra = ""): string {
  return (
    `${agentPrompt}\n\n---\n\nThis is the factory's \`${skill}\` step. Follow the \`${skill}\` skill ` +
    `(${SANDBOX_HOME}/.claude/skills/${skill}/SKILL.md). Your inputs are in /workspace/.factory/. ` +
    `Write one JSON object that matches /workspace/schemas/${skill}.result.schema.json to the file named ` +
    `by the SUPERPLANE_RESULT_FILE environment variable.\n${extra}`
  ).trim();
}

/** Python's str.splitlines(). */
export function splitLines(s: string): string[] {
  const lines = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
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

/** Models named in a stream-json transcript (init message and final usage). */
export function modelsUsed(transcript: string): string[] {
  const found: string[] = [];
  for (const ev of events(transcript)) {
    if (ev.type === "system" && ev.model) found.push(ev.model);
    if (ev.type === "assistant") {
      const m = (ev.message || {}).model;
      if (m) found.push(m);
    }
    if (ev.type === "result") found.push(...Object.keys(ev.modelUsage || {}));
  }
  return [...new Set(found)].sort(codepointCompare);
}

/** The final 'result' event of a stream-json transcript, if any. */
export function finalResult(transcript: string): Dict | null {
  let last: Dict | null = null;
  for (const ev of events(transcript)) if (ev.type === "result") last = ev;
  return last;
}
