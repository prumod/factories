/** Components the core ships. Each returns Markdown and renders nothing when it has nothing to say. */

import { stringify } from "yaml";
import { SANDBOX_HOME } from "./opensandbox.js";
import { context, setFrontmatter, type Node } from "./template.js";

const flat = (children: Node): string =>
  [children]
    .flat(Infinity as 1)
    .flatMap((c) => (c == null || typeof c === "boolean" || c === "" ? [] : [String(c)]))
    .join("");

export function Callout(props: { type: "note" | "tip" | "important" | "warning" | "caution"; title?: string; children?: Node }): string {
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
  detail?: string;
}

/** What the previous attempt got wrong, in one block. `feedback.source` says who rejected it. */
function why(feedback: Record<string, any>): string {
  if (feedback.source === "verifier") {
    const verdict = (feedback.verdict ?? {}) as { commit_sha?: string; checks?: Check[] };
    const failed = (verdict.checks ?? []).filter((c) => c.result !== "pass");
    return [
      `The verifier rejected commit \`${verdict.commit_sha}\`. Failed checks:`,
      failed.map((c) => (c.detail ? `- ${c.name}: ${c.detail}` : `- ${c.name}`)).join("\n"),
    ].join("\n\n");
  }
  if (feedback.source === "ci") return "CI failed on the pull request.";
  return `The previous attempt failed: ${feedback.reason}`;
}

/** On a fix attempt: which attempt, and what the last one got wrong. Nothing on the first attempt. */
export function FixAttempt(): string {
  const { run, maxFixAttempts } = context();
  if (run.fix_attempts < 1) return "";
  return [
    `## Fix attempt ${run.fix_attempts} of ${maxFixAttempts}`,
    ...(run.feedback ? [why(run.feedback)] : []),
    "Full feedback: /workspace/.factory/feedback.json",
  ].join("\n\n");
}

/** The approved plan: summary, numbered steps, the files it touches and its risk. */
export function Plan(props: { withRiskReason?: boolean }) {
  const plan = context().run.plan;
  if (plan === null) return "";
  const files: string[] = plan.files ?? [];
  return (
    <>
      <p>{plan.summary}</p>
      <ol>
        {(plan.steps as string[]).map((step) => (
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
export function Verdict() {
  const verdict = context().run.verdict;
  if (verdict === null) return "";
  return (
    <>
      <p>
        <strong>{verdict.verdict}</strong> on <code>{verdict.commit_sha}</code> (tamper_check: {verdict.tamper_check})
      </p>
      <p>{verdict.summary}</p>
      <ul>
        {(verdict.checks as Check[]).map((c) => (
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

/** The verdict's checks as a Markdown table. A detail's pipes become slashes and long details are cut. */
export function ChecksTable(): string {
  const checks = (context().run.verdict?.checks ?? []) as Check[];
  if (checks.length === 0) return "";
  const rows = checks.map((c) => `| ${c.name} | ${c.result} | ${head(String(c.detail ?? "").replaceAll("|", "/"), 200)} |`);
  return ["| Check | Result | Detail |", "|---|---|---|", ...rows].join("\n");
}

const IMAGE = /\.(png|jpe?g)$/i;

/** Files kept on the evidence branch: images inline, everything else as links. */
export function Evidence(props: { repo: string; branch: string | null; names: string[] }) {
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

/** The step contract every agent prompt ends with: which skill, where inputs and the result go. */
export function StepProtocol(props: { skill: string }) {
  const { skill } = props;
  return (
    <>
      ---
      <p>
        This is the factory's <code>{skill}</code> step. Follow the <code>{skill}</code> skill ({SANDBOX_HOME}/.claude/skills/{skill}/SKILL.md).
        Your inputs are in /workspace/.factory/. Write one JSON object that matches /workspace/schemas/{skill}.result.schema.json to the
        file named by the SUPERPLANE_RESULT_FILE environment variable.
      </p>
    </>
  );
}

/** The questions the factory asks the issue author, one bullet each. */
export function Questions(props: { items: string[] }) {
  return <ul>{props.items.map((q) => <li>{q}</li>)}</ul>;
}

/** The paths the factory refuses to push a change to, so the agent does not edit them. */
export function ProtectedPaths(props: { paths: string[] }) {
  if (props.paths.length === 0) return "";
  return (
    <>
      <h2>Do not edit</h2>
      <ul>{props.paths.map((p) => <li>{p}</li>)}</ul>
    </>
  );
}

/** "Factory run `id`": names this run. */
export function RunRef(): string {
  return `Factory run \`${context().run.id}\``;
}

/** "#42": the run's issue, which GitHub turns into a link. */
export function IssueRef(): string {
  return `#${context().run.ticket.number}`;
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
