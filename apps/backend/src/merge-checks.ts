import { z } from "zod";
import type { GitHubApi } from "./adapters/github.js";
import type { RiskReport } from "./risk.js";

const required = z.object({
  type: z.literal("required_status_checks"),
  ruleset_id: z.number().int().positive(),
  parameters: z.object({
    strict_required_status_checks_policy: z.literal(true),
    required_status_checks: z.array(z.object({ context: z.string(), integration_id: z.number().int().positive() })),
  }),
});
const check = z.object({
  id: z.number().int().positive(),
  head_sha: z.string(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  app: z.object({ id: z.number().int().positive() }),
  external_id: z.string().nullish(),
});
const checkPage = z.object({ total_count: z.number(), check_runs: z.array(check) });
const gates = ["factory/verdict", "factory/tamper", "factory/risk"];
const actionsApp = 15_368;

export async function mergeChecks(
  github: GitHubApi,
  repo: string,
  branch: string,
  head: string,
  checks: Array<string>,
) {
  const rules = await github.paged(`/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`);
  const strict = rules.flatMap((rule) => {
    const parsed = required.safeParse(rule);
    return parsed.success ? [parsed.data] : [];
  });
  const contexts = strict.flatMap((rule) => rule.parameters.required_status_checks);
  const app = contexts.find(({ context }) => context === gates[0])?.integration_id;
  if (
    !app ||
    app === actionsApp ||
    !gates.every((name) => contexts.some((entry) => entry.context === name && entry.integration_id === app)) ||
    !checks.every((name) => contexts.some((entry) => entry.context === name && entry.integration_id === actionsApp))
  )
    throw new Error("Missing strict, App-bound merge rules");
  for (const id of new Set(strict.map((rule) => rule.ruleset_id))) {
    const ruleset = await github.json("GET", `/repos/${repo}/rulesets/${id}`);
    if (ruleset?.id !== id || ruleset.enforcement !== "active" || ruleset.current_user_can_bypass !== "never")
      throw new Error("Cannot establish that merge rules apply without bypass");
  }
  const page = checkPage.parse(
    await github.json("GET", `/repos/${repo}/commits/${head}/check-runs`, {
      params: { filter: "latest", per_page: 100 },
    }),
  );
  if (page.total_count !== page.check_runs.length) throw new Error("Incomplete check-run evidence");
  const current = page.check_runs.filter((item) => item.head_sha === head);
  const passed = checks.every((name) => {
    const matching = current.filter((item) => item.app.id === actionsApp && item.name === name);
    return (
      matching.length > 0 && matching.every((item) => item.status === "completed" && item.conclusion === "success")
    );
  });
  return { app, current, passed };
}

/** GitHub enforces the same evidence under the installation's identity. Never accept another App's check. */
export async function publishChecks(
  github: GitHubApi,
  repo: string,
  report: RiskReport,
  runId: string,
  approved: boolean,
  observed: Awaited<ReturnType<typeof mergeChecks>>,
) {
  for (const name of gates) {
    const conclusion = name === "factory/risk" && !approved ? "action_required" : "success";
    const external_id = `${runId}:${report.base}:${report.head}:${report.version}:${name}:${conclusion}`;
    const lookup = async () => {
      const page = checkPage.parse(
        await github.json("GET", `/repos/${repo}/commits/${report.head}/check-runs`, {
          params: { check_name: name, filter: "latest", per_page: 100 },
        }),
      );
      const match = page.check_runs.find(
        (item) =>
          item.name === name &&
          item.status === "completed" &&
          item.external_id === external_id &&
          item.app.id === observed.app &&
          item.head_sha === report.head &&
          item.conclusion === conclusion,
      );
      return match ? { status: 200, text: JSON.stringify(match) } : undefined;
    };
    const previous = await lookup();
    if (previous) continue;
    const created = check.parse(
      await github.json("POST", `/repos/${repo}/check-runs`, {
        json: {
          name,
          head_sha: report.head,
          external_id,
          status: "completed",
          conclusion,
          output: {
            title: name,
            summary: `Head ${report.head}, base ${report.base}. Risk: ${report.overall}. Decision: ${report.merger}.`,
          },
        },
        landed: lookup,
      }),
    );
    if (
      created.name !== name ||
      created.status !== "completed" ||
      created.app.id !== observed.app ||
      created.head_sha !== report.head ||
      created.conclusion !== conclusion ||
      created.external_id !== external_id
    )
      throw new Error("GitHub did not confirm the requested merge check");
  }
}
