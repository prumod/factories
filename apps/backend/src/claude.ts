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

/** The file that records the `number`-th relaunch of the step's agent: a relaunch is counted from the files, so any Orchestrator sees it. */
export function relaunchFile(stepId: string, number: number): string {
  return `${TURNS_DIR}/${stepId}/relaunch-${number}`;
}

/**
 * A command that prints, one `name=value` per line, what the step's turn files say: `turn` (the number of the latest turn,
 * 0 when there is none; the number comes from the files, so a turn launched after it never reuses an earlier turn's files),
 * `exit` (that turn's exit code, once its exit-code file exists), `alive` (1 or 0: whether the turn's pid is a live process,
 * for a turn with a pid file and no exit-code file) and `relaunches` (how many times the agent was relaunched).
 */
export function turnStateCommand(stepId: string): string {
  const dir = shellQuote(`${TURNS_DIR}/${stepId}`);
  return (
    `n=0; for f in ${dir}/*.pid ${dir}/*.exit; do b=\${f##*/}; b=\${b%.*}; ` +
    `case "$b" in ''|*[!0-9]*) continue;; esac; if [ "$b" -gt "$n" ]; then n=$b; fi; done; ` +
    `echo "turn=$n"; ` +
    `if [ -f ${dir}/"$n".exit ]; then echo "exit=$(cat ${dir}/"$n".exit)"; ` +
    `elif [ -f ${dir}/"$n".pid ]; then if kill -0 "$(cat ${dir}/"$n".pid)" 2>/dev/null; then echo alive=1; else echo alive=0; fi; fi; ` +
    `set -- ${dir}/relaunch-*; if [ -e "$1" ]; then echo "relaunches=$#"; else echo relaunches=0; fi`
  );
}

/** What turnStateCommand printed. */
export interface TurnState {
  turn: number;
  /** The turn's exit code, once its exit-code file exists. */
  exit: number | null;
  /** Whether the turn's pid is alive; null when the turn has an exit code or no pid file. */
  alive: boolean | null;
  relaunches: number;
}

/** Parse the output of turnStateCommand; null when it is not that output. */
export function parseTurnState(stdout: string): TurnState | null {
  const values = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [name, ...rest] = line.trim().split("=");
    if (name !== undefined && rest.length > 0) values.set(name, rest.join("="));
  }
  const whole = (name: string): number | null => {
    const value = values.get(name)?.trim();
    return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
  };
  const turn = whole("turn");
  const relaunches = whole("relaunches");
  if (turn === null || relaunches === null) return null;
  const alive = whole("alive");
  return { turn, exit: whole("exit"), alive: alive === null ? null : alive === 1, relaunches };
}

/** A file that appears whole or not at all: write it under a temporary name, then rename it. */
function writeWhole(text: string, file: string): string {
  return `echo ${text} > ${shellQuote(file)}.tmp && mv ${shellQuote(file)}.tmp ${shellQuote(file)}`;
}

/**
 * Shell command for one agent turn: Claude Code headless in /workspace/repo; `resume` continues the sandbox's last
 * session. The turn runs in a session of its own (`setsid -w`), so its wrapper leads a process group that holds the agent
 * too: a dead wrapper's agent can be stopped by its group (`stopTurnCommand`). Where `setsid -w` cannot run (busybox's, or
 * none), the session runs in a plain shell: the pid file then leads no group, and the stop kills the pid alone. The wrapper
 * writes the pid file first, removes the previous result file, runs Claude and writes the exit code last (`turn` names both
 * files). `relaunch` names this relaunch of a dead agent: the command records its file before the turn starts.
 */
export function command(
  prompt: string,
  model: string,
  turn: TurnFiles,
  maxTurns = 80,
  effort?: string,
  resume = false,
  relaunch?: { stepId: string; number: number },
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
  // The wrapper's own pid is `$$` inside the session's shell: the pid file names the group leader.
  const wrapper = [writeWhole("$$", turn.pid), `rm -f ${RESULT_FILE}`, `cd /workspace/repo`];
  const session =
    `${wrapper.join(" && ")} && ${args.map(shellQuote).join(" ")} > ${TRANSCRIPT_FILE} 2> ${STDERR_FILE}; ` +
    `code=$?; ${writeWhole("$code", turn.exit)}; exit $code`;
  const prepare = [
    `mkdir -p ${shellQuote(turn.pid.slice(0, turn.pid.lastIndexOf("/")))}`,
    ...(relaunch ? [`: > ${shellQuote(relaunchFile(relaunch.stepId, relaunch.number))}`] : []),
  ];
  const quoted = shellQuote(session);
  return (
    `unset ANTHROPIC_API_KEY; ${prepare.join(" && ")} && ` +
    `if setsid -w true 2>/dev/null; then setsid -w sh -c ${quoted}; else sh -c ${quoted}; fi`
  );
}

/**
 * A shell function, `live_in_group`: succeeds while a process that is not a zombie has `group` as its pid or as its process
 * group. It reads /proc, where a zombie's state is `Z`: `kill -0` would count an unreaped zombie as a live process.
 */
const LIVE_IN_GROUP =
  "live_in_group() { for s in /proc/[0-9]*/stat; do " +
  'read -r line < "$s" 2>/dev/null || continue; ' +
  "pid=${line%% *}; rest=${line##*) }; set -- $rest; " +
  '{ [ "$pid" = "$group" ] || [ "$3" = "$group" ]; } || continue; ' +
  'case "$1" in Z|X) continue;; esac; return 0; done; return 1; }';

/**
 * The command that stops a dead turn's processes before its relaunch: SIGKILL to the process group its pid file names (the
 * wrapper leads it, and the agent it started is in it), or to the pid alone when no group holds it (a session that could not
 * be started, see `command`). It exits 0 once no live process is left in that group, and 1 when one survives a bounded
 * wait, or when the pid file holds no process id above 1. A zombie is not live: a sandbox's PID 1 does not reap the orphans
 * it adopts. A turn with no pid file has no group, so it exits 0.
 */
export function stopTurnCommand(stepId: string, turn: number): string {
  const pid = shellQuote(turnFiles(stepId, turn).pid);
  // A negative pid names a group. dash's kill takes it without `--` (with `--` it fails: "Illegal number").
  return (
    `group=$(cat ${pid} 2>/dev/null) || exit 0; ` +
    `case "$group" in ''|*[!0-9]*|0|1) exit 1;; esac; ` +
    `kill -KILL -"$group" 2>/dev/null || kill -KILL "$group" 2>/dev/null; ` +
    `${LIVE_IN_GROUP}; for i in $(seq 50); do live_in_group || exit 0; sleep 0.1; done; exit 1`
  );
}

/**
 * Whether a call's exit code is the wrapper's own: a shell's exit code, 0 to 126. OpenSandbox reports -1 for a command that
 * a signal or its timeout killed, and 127 for one whose error is not a number; a signal's shell code is 128 or more. None of
 * those says how the turn ended, so its files do.
 */
export function isWrapperExit(exitCode: number): boolean {
  return exitCode >= 0 && exitCode <= 126;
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
