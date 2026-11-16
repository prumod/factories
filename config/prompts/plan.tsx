/** The PLAN step's prompt: the planning agent's prompt. */
import type { PromptProps } from "factory";

export default function Plan(props: PromptProps["plan"]) {
  return <>{props.agentPrompt}</>;
}
