/** The TRIAGE step's prompt: the foreman's prompt and the automation's instruction. */
import type { PromptProps } from "factory";

export default function Triage(props: PromptProps["triage"]) {
  return (
    <>
      {props.agentPrompt}
      <h2>Automation</h2>
      {props.instruction}
    </>
  );
}
