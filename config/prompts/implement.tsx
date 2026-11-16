/**
 * The IMPLEMENT step's prompt: the implementer's prompt; on a fix attempt, what the last attempt
 * got wrong; always, the paths it must not edit and the test command.
 */
import { FixAttempt, ProtectedPaths, TestCommand, type PromptProps } from "factory";

export default function Implement(props: PromptProps["implement"]) {
  return (
    <>
      {props.agentPrompt}
      <FixAttempt />
      <ProtectedPaths paths={props.protectedPaths} />
      <TestCommand command={props.testCommand} />
    </>
  );
}
