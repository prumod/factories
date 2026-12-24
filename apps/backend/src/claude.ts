import { StepProtocol } from "./components.js";
import type { ClaudeGateway } from "./ctx.js";
import { SANDBOX_HOME } from "./opensandbox.js";

export const RESULT_FILE = "/workspace/.factory/result.json";
export const TRANSCRIPT_FILE = "/workspace/.factory/transcript.jsonl";
export const STDERR_FILE = "/workspace/.factory/claude-stderr.txt";

export function shellQuote(s: string): string {
  if (s === "") return "''";
  if (!/[^\w@%+=:,./-]/.test(s)) return s;
  return "'" + s.replaceAll("'", `'"'"'`) + "'";
}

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

export function prompt(body: string, kind: string, stageOutputs = false): string {
  return [body.trim(), StepProtocol({ kind, stageOutputs })].filter((part) => part !== "").join("\n\n");
}
