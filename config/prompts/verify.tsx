/** The VERIFY step's prompt: the reviewer's prompt. */
import type { PromptProps } from "factory";

export default function Verify(props: PromptProps["verify"]) {
  return <>{props.agentPrompt}</>;
}
