/**
 * Headless Claude Code on the subscription login (orchestrator/claude.py).
 *
 * The sandbox receives the subscription token only as CLAUDE_CODE_OAUTH_TOKEN in the
 * environment of the one command that runs Claude. ANTHROPIC_API_KEY is never set,
 * and --bare is not used because it ignores the token.
 */
import { StepProtocol } from "./components.js";
import type { ClaudeGateway } from "./ctx.js";
import { SANDBOX_HOME } from "./opensandbox.js";

export const RESULT_FILE = "/workspace/.factory/result.json";
export const TRANSCRIPT_FILE = "/workspace/.factory/transcript.jsonl";
export const STDERR_FILE = "/workspace/.factory/claude-stderr.txt";

/** Python's shlex.quote. */
export function shellQuote(s: string): string {
  if (s === "") return "''";
  if (!/[^\w@%+=:,./-]/.test(s)) return s;
  return "'" + s.replaceAll("'", `'"'"'`) + "'";
}

const TURNS_DIR = "/workspace/.factory/turns";

/**
 * The two files one agent turn leaves in the sandbox, so its outcome survives a call that drops: the pid file is written
 * first, the exit-code file last. Both are named after the step and the turn's number in it.
 */
export interface TurnFiles {
  pid: string;
  exit: string;
}

export function turnFiles(stepId: string, turn: number): TurnFiles {
  return { pid: `${TURNS_DIR}/${stepId}/${turn}.pid`, exit: `${TURNS_DIR}/${stepId}/${turn}.exit` };
}

/**
 * A command that prints the number of the step's latest turn in the sandbox (0 when it has none), then, on the next line,
 * that turn's exit code once its exit-code file exists. The number comes from the files, so a turn launched after it
 * never reuses an earlier turn's files.
 */
export function latestTurnCommand(stepId: string): string {
  const dir = shellQuote(`${TURNS_DIR}/${stepId}`);
  return (
    `n=0; for f in ${dir}/*.pid ${dir}/*.exit; do b=\${f##*/}; b=\${b%.*}; ` +
    `case "$b" in ''|*[!0-9]*) continue;; esac; if [ "$b" -gt "$n" ]; then n=$b; fi; done; ` +
    `echo "$n"; if [ -f ${dir}/"$n".exit ]; then cat ${dir}/"$n".exit; fi`
  );
}

/** A file that appears whole or not at all: write it under a temporary name, then rename it. */
function writeWhole(text: string, file: string): string {
  return `echo ${text} > ${shellQuote(file)}.tmp && mv ${shellQuote(file)}.tmp ${shellQuote(file)}`;
}

/**
 * Shell command for one agent turn: Claude Code headless in /workspace/repo; `resume` continues the sandbox's last
 * session. One foreground shell writes the pid file, removes the previous result file, runs Claude and writes the exit
 * code last (`turn` names both files).
 */
export function command(
  prompt: string,
  model: string,
  turn: TurnFiles,
  maxTurns = 80,
  effort?: string,
  resume = false,
): string {
  const args = [
    "claude",
    "-p",
    ...(resume ? ["--continue"] : []),
    prompt,
    "--model",
    model,
    ...(effort ? ["--effort", effort] : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    "--max-turns",
    String(maxTurns),
  ];
  const prepare = [
    `mkdir -p ${shellQuote(turn.pid.slice(0, turn.pid.lastIndexOf("/")))}`,
    writeWhole("$$", turn.pid),
    `rm -f ${RESULT_FILE}`,
  ];
  return (
    `unset ANTHROPIC_API_KEY; ${prepare.join(" && ")} && cd /workspace/repo && ` +
    `${args.map(shellQuote).join(" ")} > ${TRANSCRIPT_FILE} 2> ${STDERR_FILE}; ` +
    `code=$?; ${writeWhole("$code", turn.exit)}; exit $code`
  );
}

/**
 * The environment of the command that runs Claude. With a gateway, Claude Code gets its URL and key and no subscription
 * token, so every request goes to the gateway; without one it gets the subscription token.
 */
export function env(oauthTokenValue: string, gateway?: ClaudeGateway): Record<string, string> {
  const credentials: Record<string, string> = gateway
    ? { ANTHROPIC_BASE_URL: gateway.url, ANTHROPIC_AUTH_TOKEN: gateway.token }
    : { CLAUDE_CODE_OAUTH_TOKEN: oauthTokenValue };
  return {
    ...credentials,
    FACTORY_RESULT_FILE: RESULT_FILE,
    HOME: SANDBOX_HOME,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CI: "1",
  };
}

/** The step's prompt followed by the step protocol: the kind of result, where inputs and the result go. */
export function prompt(body: string, kind: string): string {
  return [body.trim(), StepProtocol({ kind })].filter((part) => part !== "").join("\n\n");
}
