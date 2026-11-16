/**
 * The IMPLEMENT agent's prompt: its agent.md; on a fix attempt, what the last attempt got wrong;
 * always, the paths it must not edit and the test command.
 */
import { FixAttempt, ProtectedPaths, TestCommand, type On } from "factory";

export default (on: On) =>
  on("implement-prompt", ({ run, factory, agent }) => (
    <>
      {agent.prompt}
      <FixAttempt attempt={run.fix_attempts} of={factory.limit("max_fix_attempts")} feedback={run.feedback} />
      <ProtectedPaths paths={factory.protectedPaths} />
      <TestCommand command={factory.testCommand} />
    </>
  ));
