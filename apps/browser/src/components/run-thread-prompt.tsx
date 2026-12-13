/** What a run asks of a person in its Run Thread: a Gate, a Worker's Question or the reason it escalated. */
import type { RunThreadPrompt } from "@factory/api";

const TITLES: Record<RunThreadPrompt["kind"], string> = {
  question: "A question for you",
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
 * page and push the reply controls below the fold. `tabIndex` lets the keyboard scroll it.
 */
export function RunThreadPromptCard({ prompt }: { prompt: RunThreadPrompt }) {
  return (
    <section
      aria-label="Prompt"
      tabIndex={0}
      className="mt-6 max-h-[40vh] overflow-y-auto rounded-md border px-4 py-3 text-sm"
    >
      <h2 className="font-medium">{TITLES[prompt.kind]}</h2>
      {prompt.kind === "question" && (
        <>
          <p className="mt-2 whitespace-pre-wrap">{prompt.prompt}</p>
          <List label="Choices" items={prompt.choices} />
        </>
      )}
      {prompt.kind === "gate" && (
        <>
          <p className="mt-2 whitespace-pre-wrap">{prompt.text}</p>
        </>
      )}
      {prompt.kind === "escalation" && <p className="mt-2">{prompt.reason}</p>}
    </section>
  );
}
