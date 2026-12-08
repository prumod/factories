/** What a run asks of a person in its Run Thread: the questions, the plan to approve, a Worker's Question, or why it escalated. */
import type { RunThreadPrompt } from "@factory/api";

const TITLES: Record<RunThreadPrompt["kind"], string> = {
  needs_info: "Questions for you",
  question: "A question for you",
  approval_request: "Approval requested",
  plan_approval: "Plan awaiting approval",
  gate: "Waiting at a gate",
  escalation: "Why the run escalated",
};

function List({ label, items }: { label: string; items: Array<string> }) {
  if (items.length === 0) return null;
  return (
    <div className="mt-2">
      <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
      <ul className="list-disc pl-5">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The card scrolls inside a fixed share of the viewport: a long request (a whole .feature file) would otherwise fill the
 * page and push the Approve and Decline controls below the fold. `tabIndex` lets the keyboard scroll it.
 */
export function RunThreadPromptCard({ prompt }: { prompt: RunThreadPrompt }) {
  return (
    <section
      aria-label="Prompt"
      tabIndex={0}
      className="mt-6 max-h-[40vh] overflow-y-auto rounded-md border px-4 py-3 text-sm"
    >
      <h2 className="font-medium">{TITLES[prompt.kind]}</h2>
      {prompt.kind === "needs_info" && <List label="Questions" items={prompt.questions} />}
      {prompt.kind === "question" && (
        <>
          <p className="mt-2 whitespace-pre-wrap">{prompt.prompt}</p>
          <List label="Choices" items={prompt.choices} />
        </>
      )}
      {prompt.kind === "approval_request" && (
        <>
          {prompt.approvalKind && <p className="mt-1 text-xs text-muted-foreground">Kind: {prompt.approvalKind}</p>}
          <p className="mt-2 whitespace-pre-wrap">{prompt.text}</p>
        </>
      )}
      {prompt.kind === "plan_approval" && (
        <>
          <p className="mt-2">{prompt.plan.summary}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Risk: {prompt.plan.risk}
            {prompt.plan.riskReason ? ` (${prompt.plan.riskReason})` : ""}
          </p>
          <List label="Steps" items={prompt.plan.steps} />
          <List label="Files" items={prompt.plan.files} />
          <List label="Tests" items={prompt.plan.tests} />
        </>
      )}
      {prompt.kind === "gate" && (
        <>
          <p className="mt-2 whitespace-pre-wrap">{prompt.text}</p>
          <List label="Routes" items={prompt.routes.map((r) => `${r.label ?? r.to}: ${r.when}`)} />
        </>
      )}
      {prompt.kind === "escalation" && <p className="mt-2">{prompt.reason}</p>}
    </section>
  );
}
