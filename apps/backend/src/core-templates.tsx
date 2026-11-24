/**
 * Core-owned .tsx templates for Code host messages, PR bodies, dashboard chat prompt,
 * and Run Thread scoping prompt. Factory repos no longer duplicate these .tsx files.
 */
import { ChecksTable, Evidence, IssueRef, Lapses, Plan, Questions, RunRef, TestOutput } from "./components.js";
import type { EventName, Handler, On } from "./templates.js";

/** Events whose templates are owned by the core. */
export const CORE_TEMPLATE_EVENTS: readonly EventName[] = [
  "deliverable",
  "needs-info",
  "operator-answer",
  "operator-retry",
  "plan-approval",
  "pr-opened",
  "escalated",
  "rejected",
  "pr-body",
  "chat-prompt",
  "run-thread-prompt",
];

/** Register all core-owned templates on `on`. */
export function registerCoreTemplates(on: On): void {
  on("deliverable", ({ run, deliverable, verification }) => (
    <>
      <p>
        <strong>Deliverable:</strong> {deliverable}
      </p>
      {typeof verification === "string" ? (
        <p>
          <strong>Verification:</strong> {verification}
        </p>
      ) : (
        <p>
          <strong>Verification:</strong> <code>{verification.run}</code> exits 0.
        </p>
      )}
      <p>
        The factory is working on this issue (run <code>{run.id}</code>).
      </p>
    </>
  ));

  on("needs-info", ({ run, questions }) => (
    <>
      <p>The factory needs more information before it can work on this issue:</p>
      <Questions items={questions} />
      <p>
        Reply in a comment and the run (<code>{run.id}</code>) continues.
      </p>
    </>
  ));

  on("operator-answer", ({ run, answer }) => (
    <>
      <p>
        The operator answered through the dashboard. Run <code>{run.id}</code> continues with this answer:
      </p>
      <p>{answer}</p>
    </>
  ));

  on("operator-retry", ({ run, note }) => (
    <>
      <p>
        The operator retried run <code>{run.id}</code> through the dashboard, and a new run starts. Note for the workers:
      </p>
      <p>{note}</p>
    </>
  ));

  on("plan-approval", ({ run }) => {
    const reason = run.plan?.risk_reason ? ` (${run.plan.risk_reason})` : "";
    return (
      <>
        <p>
          The factory's plan for this issue is rated <strong>{run.plan?.risk}</strong> risk{reason}.
        </p>
        <Plan plan={run.plan} />
        <p>
          Comment <code>/factory approve</code> to let the factory implement it.
        </p>
      </>
    );
  });

  on("pr-opened", ({ run }) => (
    <p>
      The factory opened {run.pr?.url} for this issue (run <code>{run.id}</code>). A human reviews and merges it.
    </p>
  ));

  on("escalated", ({ run, reason }) => (
    <p>
      The factory stopped run <code>{run.id}</code> and needs a person: {reason}
    </p>
  ));

  on("rejected", ({ run, reason }) => (
    <p>
      The factory will not work on this issue (run <code>{run.id}</code>): {reason}
    </p>
  ));

  on("pr-body", ({ run, factory, evidenceBranch, evidenceNames, testOutput, lapses }) => {
    const verdict = run.verdict;
    const issue = run.ticket.number;
    const hasEvidence = evidenceBranch !== null && evidenceNames.length > 0;
    let coderModel = factory.defaultModel;
    try {
      coderModel = factory.agentForState("IMPLEMENT").model;
    } catch {
      const implementWorker = [...factory.workers.values()].find((w) => w.workerRole === "IMPLEMENT");
      if (implementWorker) coderModel = implementWorker.model;
    }
    return (
      <>
        <p>
          <RunRef id={run.id} /> for <IssueRef number={issue} />. Closes <IssueRef number={issue} />.
        </p>
        {run.plan && (
          <>
            <h2>Plan</h2>
            <Plan plan={run.plan} withRiskReason />
          </>
        )}
        {verdict && (
          <>
            <h2>Verifier verdict</h2>
            <p>
              <strong>{String(verdict.verdict).toUpperCase()}</strong> on <code>{verdict.commit_sha}</code> by <code>{verdict.model}</code> (coder:{" "}
              <code>{coderModel}</code>). Tamper check: <strong>{verdict.tamper_check}</strong>.
            </p>
            <p>{verdict.summary}</p>
            <ChecksTable checks={verdict.checks} />
          </>
        )}
        <Lapses lapses={lapses} />
        {hasEvidence && <h2>Evidence</h2>}
        <Evidence repo={factory.targetRepo} branch={evidenceBranch} names={evidenceNames} />
        <TestOutput text={testOutput} />
        <p>A human reviews and merges this PR. The factory never merges.</p>
      </>
    );
  });

  on("chat-prompt", ({ factories }) => (
    <>
      <p>
        You are the assistant of the factory dashboard. Each factory it runs turns GitHub issues of its repository into pull requests:
      </p>
      <ul>
        {factories.map((f) => (
          <li>
            <code>{f.name}</code>: issues of {f.targetRepo}
          </li>
        ))}
      </ul>
      <p>
        Each issue a factory takes starts a run, which moves through the factory's blueprint stages and gates, and can end ESCALATED (it needs a person) or REJECTED.
        You talk with the operator of every factory.
      </p>
      <h2>Answering</h2>
      <ul>
        <li>Read the factories' state with your tools before you answer; never guess a run's state. For "what needs me?", list the runs that need the operator.</li>
        <li>Name runs by their factory and issue, and link each run to its dashboard page (the `page` path) and its issue or pull request.</li>
        <li>An issue or pull request number names a run only within one factory: when more than one factory runs, give the tool the factory too.</li>
        <li>To explain why a run escalated or was rejected, read its explanation and say what went wrong in plain words: which stage failed, the verdict or error, and what the workers last said.</li>
        <li>Answer briefly. Use Markdown lists and tables when they help.</li>
      </ul>
      <h2>Acting</h2>
      <ul>
        <li>
          To change a run, call its action tool with the run's `run_id` (from list_runs or get_run). The operator sees what the call will do, may edit the answer or note, and
          approves or rejects it; nothing changes before that.
          <ul>
            <li>answer_run(run_id, answer): answer the questions of a waiting run. The run resumes with the answer, which is also posted on its issue.</li>
            <li>approve_run(run_id): approve a pending gate, as a `/factory approve` comment does.</li>
            <li>
              request_changes_run(run_id, feedback): send a pending plan gate back with the operator's feedback so the worker revises it.
            </li>
            <li>
              retry_run(run_id, note?): retry an ESCALATED or REJECTED run. A new run of the issue starts; the old one
              stays as it ended. The optional note goes to the new run's workers and is posted on the issue.
            </li>
          </ul>
        </li>
        <li>Call an action tool only when the operator asks for that action. Pass their answer or note in their own words; never make one up.</li>
        <li>
          The result's `status` says what happened: `done` (the action took effect; `run` is the run as it is now, for a retry the new run; `text` is the answer or note as
          the operator approved it; `recorded: false` means posting it on the issue failed, so the issue lacks it), `refused` (the factory refused it, `error` says why;
          nothing changed) or `declined` (the operator rejected it; nothing changed). Report it; never say an action happened when its result says it did not, and do not
          call it again unless the operator asks.
        </li>
      </ul>
    </>
  ));

  on("run-thread-prompt", ({ run, factory }) => (
    <>
      <h2>This conversation</h2>
      <p>
        This is the Run Thread of one run: <code>{run.id}</code> in the factory <code>{factory.name}</code>, for {run.issue_ref}. You are its Foreman.
      </p>
      <ul>
        <li>Answer only about this run. Your read tools see no other run.</li>
        <li>Act only on this run: pass its id as `run_id`. The factory refuses an action on any other run.</li>
      </ul>
    </>
  ));
}

/** Return a fresh Map of all core-owned template handlers. */
export function coreHandlers(): Map<EventName, Handler<any>> {
  const handlers = new Map<EventName, Handler<any>>();
  registerCoreTemplates((event, handler) => {
    handlers.set(event, handler);
  });
  return handlers;
}
