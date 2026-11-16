/** The prompt text the core adds for each step, on top of the agent's own prompt. */

import { ChecksTable, Evidence, FixAttempt, IssueRef, Plan, ProtectedPaths, Questions, RunRef, StepProtocol, TestCommand, TestOutput, Verdict } from "./components.js";
import { context } from "./template.js";

/** Everything an agent receives: its own prompt, the step contract, then the step's extra text. */
export const stepPrompt = (args: { agentPrompt: string; skill: string; extra: string }) => () => (
  <>
    {args.agentPrompt.trim()}
    <StepProtocol skill={args.skill} />
    {args.extra.trim()}
  </>
);

/** The SuperPlane work order's body: the issue URL, the run and the issue text. */
export const workOrderView = () => {
  const { ticket } = context().run;
  return (
    <>
      <p>{ticket.url}</p>
      <p>
        <RunRef />.
      </p>
      <p>{ticket.body}</p>
    </>
  );
};

/** The needs-info comment's list of questions. */
export const questionsView = (items: string[]) => () => <Questions items={items} />;

/** The implement step: on a fix attempt, what the last attempt got wrong; always, the paths it must not edit and the test command. */
export const implementExtra = (protectedPaths: string[], testCommand: string | null) => () => (
  <>
    <FixAttempt />
    <ProtectedPaths paths={protectedPaths} />
    <TestCommand command={testCommand} />
  </>
);

/** The plan as Markdown, for the plan-approval comment and the SuperPlane artifact. */
export const planView = () => <Plan />;

/** The verifier's verdict as Markdown, for the SuperPlane artifact. */
export const verdictView = () => <Verdict />;

/** What the pull request body shows besides the run itself. */
export interface PrBodyData {
  repo: string;
  /** The branch that holds the evidence files, or null when none were pushed. */
  evidenceBranch: string | null;
  evidenceNames: string[];
  /** The model that wrote the change. */
  coderModel: string;
  /** The test command's output; empty when there is none. */
  testOutput: string;
}

/** The pull request description: plan, verdict with its checks, evidence and the test output tail. */
export const prBodyView = (data: PrBodyData) => () => {
  const { run } = context();
  const verdict = run.verdict;
  const hasEvidence = data.evidenceBranch !== null && data.evidenceNames.length > 0;
  return (
    <>
      <p>
        <RunRef /> for <IssueRef />. Closes <IssueRef />.
      </p>
      {run.plan && (
        <>
          <h2>Plan</h2>
          <Plan withRiskReason />
        </>
      )}
      {verdict && (
        <>
          <h2>Verifier verdict</h2>
          <p>
            <strong>{String(verdict.verdict).toUpperCase()}</strong> on <code>{verdict.commit_sha}</code> by <code>{verdict.model}</code> (coder:{" "}
            <code>{data.coderModel}</code>). Tamper check: <strong>{verdict.tamper_check}</strong>.
          </p>
          <p>{verdict.summary}</p>
          <ChecksTable />
        </>
      )}
      {hasEvidence && <h2>Evidence</h2>}
      <Evidence repo={data.repo} branch={data.evidenceBranch} names={data.evidenceNames} />
      <TestOutput text={data.testOutput} />
      <p>A human reviews and merges this PR. The factory never merges.</p>
    </>
  );
};
