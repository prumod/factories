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

/**
 * Shell command for one agent turn: Claude Code headless, run as a background command in /workspace/repo; `resume`
 * continues the sandbox's last session. It removes the previous result file, then replaces its shell with Claude (`exec`),
 * so the command's status is Claude's own: its exit code, or the signal that killed it.
 */
export function command(
  prompt: string,
  model: string,
  maxTurns = 80,
  effort?: string,
  resume = false,
  mcpConfig?: string,
): string {
  const args = [
    "claude",
    "-p",
    ...(resume ? ["--continue"] : []),
    prompt,
    ...(model === "" ? [] : ["--model", model]),
    ...(effort ? ["--effort", effort] : []),
    ...(mcpConfig ? ["--mcp-config", mcpConfig] : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    "--max-turns",
    String(maxTurns),
  ];
  return (
    `unset ANTHROPIC_API_KEY; rm -f ${RESULT_FILE} && ` +
    `exec ${args.map(shellQuote).join(" ")} > ${TRANSCRIPT_FILE} 2> ${STDERR_FILE}`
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
export function prompt(body: string, kind: string, stageOutputs = false): string {
  return [body.trim(), StepProtocol({ kind, stageOutputs })].filter((part) => part !== "").join("\n\n");
}
