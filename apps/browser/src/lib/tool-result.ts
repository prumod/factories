/**
 * A chat tool call's result as assistant-ui holds it: an object while the browser has it from the
 * call it ran, or JSON text once it went through the agent (the read tools always answer JSON text).
 * Text that is not JSON stays text.
 */
export function parseToolResult(result: unknown): unknown {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
