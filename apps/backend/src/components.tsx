/** Components the core ships. Each returns Markdown and renders nothing when it has nothing to say. */

import { stringify } from "yaml";
import { SANDBOX_HOME } from "./opensandbox.js";
import { setFrontmatter } from "./template.js";
import type { Node } from "./template.js";

const flat = (children: Node): string =>
  [children]
    .flat(Infinity as 1)
    .flatMap((c) => (c === null || c === undefined || typeof c === "boolean" || c === "" ? [] : [String(c)]))
    .join("");

export function Callout(props: {
  type: "note" | "tip" | "important" | "warning" | "caution";
  title?: string;
  children?: Node;
}): string {
  const body = flat(props.children);
  if (body === "") return "";
  const lines = [`[!${props.type.toUpperCase()}]`, ...(props.title ? [`**${props.title}**`] : []), ...body.split("\n")];
  return lines.map((l) => `> ${l}`).join("\n");
}

export function Frontmatter(props: { data: Record<string, unknown> }): string {
  if (Object.keys(props.data).length === 0) return "";
  setFrontmatter(`---\n${stringify(props.data).trimEnd()}\n---`);
  return "";
}

interface Check {
  name: string;
  result: string;
  detail?: string | null;
}

/** What the previous attempt got wrong, in one block. `feedback.source` says who rejected it. */
function why(feedback: Record<string, any>): string {
  if (feedback.source === "verifier") {
    const verdict = (feedback.verdict ?? {}) as { commit_sha?: string; checks?: Array<Check> };
    const failed = (verdict.checks ?? []).filter((c) => c.result !== "pass");
    return [
      `The verifier rejected commit \`${verdict.commit_sha}\`. Failed checks:`,
      failed.map((c) => (c.detail ? `- ${c.name}: ${c.detail}` : `- ${c.name}`)).join("\n"),
    ].join("\n\n");
  }
  if (feedback.source === "ci") return "CI failed on the pull request.";
  return `The previous attempt failed: ${feedback.reason}`;
}

/** On a fix attempt: which attempt of how many, and what the last one got wrong. Nothing on the first attempt. */
export function FixAttempt(props: { attempt: number; of: number; feedback: Record<string, any> | null }): string {
  if (props.attempt < 1) return "";
  return [
    `## Fix attempt ${props.attempt} of ${props.of}`,
    ...(props.feedback ? [why(props.feedback)] : []),
    "Full feedback: /workspace/.factory/feedback.json",
  ].join("\n\n");
}

/** The approved plan: summary, numbered steps, the files it touches and its risk. */
export function Plan(props: { plan: Record<string, any> | null; withRiskReason?: boolean }) {
  const plan = props.plan;
  if (!plan) return "";
  const files: Array<string> = plan.files ?? [];
  return (
    <>
      <p>{plan.summary}</p>
      <ol>
        {(plan.steps as Array<string>).map((step) => (
          <li>{step}</li>
        ))}
      </ol>
      {files.length > 0 && <p>Files: {files.join(", ")}</p>}
      <p>
        Risk: {plan.risk}
        {props.withRiskReason && plan.risk_reason ? `. ${plan.risk_reason}` : ""}
      </p>
    </>
  );
}

/** The verifier's verdict: the verdict line, its summary and one line per check. */
export function Verdict(props: { verdict: Record<string, any> | null }) {
  const verdict = props.verdict;
  if (!verdict) return "";
  return (
    <>
      <p>
        <strong>{verdict.verdict}</strong> on <code>{verdict.commit_sha}</code> (tamper_check: {verdict.tamper_check})
      </p>
      <p>{verdict.summary}</p>
      <ul>
        {(verdict.checks as Array<Check>).map((c) => (
          <li>
            {c.name}: {c.result}
            {c.detail ? ` ${c.detail}` : ""}
          </li>
        ))}
      </ul>
    </>
  );
}

/** The first and last `n` characters, counted by code point. */
const head = (text: string, n: number): string => Array.from(text).slice(0, n).join("");
const last = (text: string, n: number): string => Array.from(text).slice(-n).join("");

/** A verdict's checks as a Markdown table. A detail's pipes become slashes and long details are cut. */
export function ChecksTable(props: { checks: Array<Check> | null | undefined }): string {
  const checks = props.checks ?? [];
  if (checks.length === 0) return "";
  const rows = checks.map(
    (c) => `| ${c.name} | ${c.result} | ${head(String(c.detail ?? "").replaceAll("|", "/"), 200)} |`,
  );
  return ["| Check | Result | Detail |", "|---|---|---|", ...rows].join("\n");
}

const IMAGE = /\.(png|jpe?g)$/i;

/** Files kept on the evidence branch: images inline, everything else as links. */
export function Evidence(props: { repo: string; branch: string | null; names: Array<string> }) {
  if (props.branch === null || props.names.length === 0) return "";
  const url = (name: string) => `https://github.com/${props.repo}/blob/${props.branch}/${name}`;
  const files = props.names.filter((n) => !IMAGE.test(n));
  const images = props.names.filter((n) => IMAGE.test(n));
  return (
    <>
      <ul>
        {files.map((n) => (
          <li>
            <a href={url(n)}>{n}</a>
          </li>
        ))}
      </ul>
      {images.map((n) => `![${n}](${url(n)}?raw=true)`)}
    </>
  );
}

/** The end of a long log, collapsed. */
export function TestOutput(props: { text: string; chars?: number }): string {
  if (props.text === "") return "";
  return `<details><summary>Test output (tail)</summary>\n\n\`\`\`\n${last(props.text, props.chars ?? 2500)}\n\`\`\`\n</details>`;
}

/** A command's output as a fenced code block (empty output prints "(no output)"). */
export function CommandOutput(props: { text: string }): string {
  const text = props.text.trim() === "" ? "(no output)" : props.text.replace(/\n+$/, "");
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

/** The step contract every agent prompt ends with: the kind of result, where inputs and the result go. */
export function StepProtocol({ kind, stageOutputs = false }: { kind: string; stageOutputs?: boolean }) {
  return (
    <>
      ---
      <p>
        This is the factory&apos;s <code>{kind}</code> step. Follow the stage instructions above; the skills you may use
        are in {SANDBOX_HOME}/.claude/skills/. Your inputs are in /workspace/.factory/. Write one JSON object that
        matches /workspace/schemas/{kind}.result.schema.json to the file named by the FACTORY_RESULT_FILE environment
        variable.
      </p>
      {stageOutputs && (
        <p>
          Extend the result object with an <code>outputs</code> field for the Stage outputs described above.
        </p>
      )}
    </>
  );
}

/** The stage's outgoing routes: where each leads and when to take it. The Worker writes the stage it takes as `route`. */
export function Routes(props: { routes: Array<{ to: string; when: string; label?: string }> }) {
  const { routes } = props;
  if (routes.length === 0) return "";
  return (
    <>
      <h2>Next stage</h2>
      <p>
        {routes.length === 1
          ? "When you finish, the run goes to the stage below. Write it as `route` in the result file, or leave `route` out."
          : "When you finish, choose where the run goes next and write that stage as `route` in the result file. The routes are:"}
      </p>
      <ul>
        {routes.map((r) => (
          <li>
            <code>{r.to}</code>: {r.when}
          </li>
        ))}
      </ul>
    </>
  );
}

/** The Skills the stage and its Worker name, which the Worker uses for this stage. */
export function StageSkills(props: { skills: Array<string> }) {
  if (props.skills.length === 0) return "";
  return (
    <>
      <h2>Skills for this stage</h2>
      <ul>
        {props.skills.map((s) => (
          <li>
            <code>{s}</code>
          </li>
        ))}
      </ul>
    </>
  );
}

/** The questions the factory asks the issue author, one bullet each. */
export function Questions(props: { items: Array<string> }) {
  return (
    <ul>
      {props.items.map((q) => (
        <li>{q}</li>
      ))}
    </ul>
  );
}

/** The paths the factory refuses to push a change to, so the agent does not edit them. */
export function ProtectedPaths(props: { paths: Array<string> }) {
  if (props.paths.length === 0) return "";
  return (
    <>
      <h2>Do not edit</h2>
      <ul>
        {props.paths.map((p) => (
          <li>{p}</li>
        ))}
      </ul>
    </>
  );
}

/** The rules of the run's enforced attachments, one section per stake. */
export function EnforcedRules(props: { rules: Array<{ stake: string; rule: string }> }): string {
  if (props.rules.length === 0) return "";
  return ["## Rules for this run", ...props.rules.map((r) => `### ${r.stake}\n\n${r.rule}`)].join("\n\n");
}

/** The run's lapses: each stake whose unaided attachment was graded Again, with the grader's reason. */
export function Lapses(props: { lapses: Array<{ stake: string; violation_count: number; reason: string }> }): string {
  if (props.lapses.length === 0) return "";
  const lines = props.lapses.map(
    (l) =>
      `- \`${l.stake}\` (${l.violation_count} ${l.violation_count === 1 ? "violation" : "violations"}): ${l.reason}`,
  );
  return ["## Stake lapses", lines.join("\n")].join("\n\n");
}

/** "Factory run `id`": names a run. */
export function RunRef(props: { id: string }): string {
  return `Factory run \`${props.id}\``;
}

/** "#42": an issue of the target repo, which GitHub turns into a link. */
export function IssueRef(props: { number: number }): string {
  return `#${props.number}`;
}

/** The command the verifier runs; the agent can run it first. */
export function TestCommand(props: { command: string | null }) {
  if (!props.command) return "";
  return (
    <>
      <h2>Test command</h2>
      <p>
        <code>{props.command}</code>
      </p>
    </>
  );
}
