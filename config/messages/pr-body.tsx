/** The pull request description: plan, verdict with its checks, evidence and the test output tail. */
import { ChecksTable, Evidence, IssueRef, Plan, RunRef, TestOutput, run, type MessageProps } from "factory";

export default function PrBody(props: MessageProps["pr-body"]) {
  const verdict = run.verdict;
  const hasEvidence = props.evidenceBranch !== null && props.evidenceNames.length > 0;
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
            <code>{props.coderModel}</code>). Tamper check: <strong>{verdict.tamper_check}</strong>.
          </p>
          <p>{verdict.summary}</p>
          <ChecksTable />
        </>
      )}
      {hasEvidence && <h2>Evidence</h2>}
      <Evidence repo={props.repo} branch={props.evidenceBranch} names={props.evidenceNames} />
      <TestOutput text={props.testOutput} />
      <p>A human reviews and merges this PR. The factory never merges.</p>
    </>
  );
}
