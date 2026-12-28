import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import {
  assess,
  diffFacts,
  familiesIn,
  matchesAny,
  parseUnifiedDiff,
  QUESTIONS,
  settingsFrom,
} from "risk-skills/pr-risk";
import { z } from "zod";
import type { Config, RiskReview } from "./config.js";
import type { StepCtx } from "./ctx.js";
import type { Run, Step } from "./db.js";
import type { Workspace } from "./gitops.js";
import { AgentSandbox, fenceOf, StepFailure } from "./sandbox-runner.js";

const levels = ["low", "medium", "high"] as const;
type Level = (typeof levels)[number];
const weights = [
  ["impact", 2],
  ["verification", 2],
  ["rollback", 1.5],
  ["detection", 1],
  ["alignment", 1],
] as const;
const rating = z.object({ level: z.enum(levels), why: z.string().trim().min(1).max(1200) });
const ratingsSchema = z
  .object({ impact: rating, verification: rating, rollback: rating, detection: rating, alignment: rating })
  .strict();
type Ratings = z.infer<typeof ratingsSchema>;
export interface RiskReport {
  method: RiskReview["method"];
  head: string;
  base: string;
  version: string;
  reviewer: string;
  ratings: Ratings;
  overall: Level;
  merger: "agent" | "person" | "blocked";
  lines: number;
  reasons: Array<string>;
}

export function mergeRisk(ratings: Ratings): Level {
  const sum = weights.reduce((total, [name, weight]) => total + (levels.indexOf(ratings[name].level) + 1) * weight, 0);
  const score = sum / weights.reduce((total, [, weight]) => total + weight, 0);
  return score < 1.5 ? "low" : score < 2.25 ? "medium" : "high";
}

const riskValidators = new Map<string, ValidateFunction>();

function validateReport(factory: Config, value: unknown): value is RiskReport {
  const schemaPath = factory.schemaPath("risk.schema.json");
  let validate = riskValidators.get(schemaPath);
  if (!validate) {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    validate = new Ajv2020({ strict: false }).compile(schema);
    riskValidators.set(schemaPath, validate);
  }
  return validate(value) === true;
}

function readPatterns(factory: Config): Array<string> {
  const file = "policies/protected-paths.txt";
  return [...new Set([join(factory.coreDir, "defaults", file), factory.policyPath(file)])].flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#")),
  );
}

function parseStats(stats: string) {
  return stats
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [added, removed, ...rest] = row.split("\t");
      const path = rest.join("\t");
      if (!path || !added || !removed) throw new StepFailure("Incomplete change list");
      return { path, lines: added === "-" || removed === "-" ? null : Number(added) + Number(removed) };
    });
}

function reviewerFamily(model: string) {
  if (/^claude-/i.test(model)) return "Anthropic";
  if (/^gemini-/i.test(model)) return "Google";
  if (/^(gpt-|codex)/i.test(model)) return "OpenAI";
  return null;
}

type Evidence = Awaited<ReturnType<Workspace["reviewInputs"]>>;

export function assessRisk(
  factory: Config,
  review: RiskReview,
  head: string,
  base: string,
  evidence: Evidence,
  ratings: Ratings,
  authors: Array<string>,
): RiskReport {
  const changes = parseStats(evidence.stats);
  const lines = changes.reduce((sum, file) => sum + (file.lines ?? 0), 0);
  const patterns = readPatterns(factory);
  const protectedFiles = changes.filter(({ path }) => matchesAny(path, patterns)).map(({ path }) => path);
  const reasons: Array<string> = [];
  const max = factory.raw.merge.max_lines ?? 200;
  if (lines >= max) reasons.push(`Change has ${lines} lines. Automatic merge requires fewer than ${max}.`);
  if (!changes.length || changes.some(({ lines, path }) => lines === null || /[\r\n\t]/.test(path)))
    reasons.push("Incomplete text diff");
  if (protectedFiles.length) reasons.push(`Protected paths: ${protectedFiles.join(", ")}`);
  const family = reviewerFamily(review.model);
  const settings = settingsFrom(evidence.policy ?? {});
  const authorFamilies = [...authors, ...familiesIn([evidence.commits], settings.families)];
  if (
    (review.provider === "claude" && family !== "Anthropic") ||
    (review.provider === "agy" && family !== "Google") ||
    !family ||
    !authors.length ||
    authorFamilies.includes(family) ||
    authors.includes("unknown")
  )
    reasons.push("An independent reviewer could not be established");
  let overall: Level;
  let merger: RiskReport["merger"] = "agent";
  if (review.method === "pr-risk") {
    if (!evidence.policy || !evidence.policy.paths || evidence.policy.agentClears !== "low")
      throw new StepFailure("Base policy must explicitly authorize low risk only");
    const files = parseUnifiedDiff(evidence.diff);
    const incomplete =
      files.length !== changes.length ||
      files.some(
        (file, index) =>
          file.path !== changes[index]?.path || file.added.length + file.removed.length !== changes[index]?.lines,
      );
    if (incomplete) reasons.push("Diff paths or counts do not match Git");
    const decision = assess({
      facts: {
        ...diffFacts(files, settings),
        checks: "success",
        isPullRequest: true,
        draft: false,
        conflicts: false,
        behind: false,
        diffMissing: incomplete,
        authorFamilies,
      },
      judgments: { by: { family, model: review.model }, ratings },
      settings,
    });
    overall = decision.risk;
    merger = decision.merger;
    reasons.push(...decision.reasons.map((item) => item.because));
    if (overall !== "low") reasons.push("Automatic clearance requires low risk");
  } else {
    overall = mergeRisk(ratings);
    if (overall !== "low") reasons.push("Risk exceeds the automatic merge limit");
  }
  if (reasons.length && merger === "agent") merger = "person";
  const report = {
    method: review.method,
    head,
    base,
    version: factory.mergeVersion,
    reviewer: review.model,
    ratings,
    overall,
    merger,
    lines,
    reasons,
  };
  if (!validateReport(factory, report)) throw new StepFailure("Invalid risk report");
  return report;
}

export async function independentReview(
  ctx: StepCtx,
  run: Run,
  step: Step,
  review: RiskReview,
  base: string,
  head: string,
  workspace: Workspace,
) {
  const factory = ctx.cfg;
  const previous = run.pr?.risk;
  if (
    previous &&
    validateReport(factory, previous) &&
    previous.head === head &&
    previous.base === base &&
    previous.version === factory.mergeVersion &&
    previous.method === review.method &&
    previous.reviewer === review.model
  )
    return previous;
  const evidence = await workspace.reviewInputs(base, head, review.method === "pr-risk");
  const authors = (await ctx.db.stepsForRun(run.id))
    .filter((item) => item.role === "coder")
    .flatMap((item) => {
      const expected = item.provider === "claude" ? "Anthropic" : "Google";
      const observed = (item.models_used ?? []).map((model) => reviewerFamily(model) ?? "unknown");
      return [
        expected,
        ...(item.model ? [reviewerFamily(item.model) ?? "unknown"] : []),
        ...(observed.length ? observed : ["unknown"]),
      ];
    });
  const rubric =
    review.method === "pr-risk"
      ? JSON.stringify(QUESTIONS, null, 2)
      : readFileSync(join(factory.coreDir, "defaults/merge-risk/SKILL.md"), "utf8");
  const ratings = await AgentSandbox.use(ctx, run, step, async (sandbox) => {
    await sandbox.loadInputs(null, {});
    await sandbox.putInputs({
      "rubric.md": rubric,
      "change.diff": ctx.redactor.text(evidence.diff),
      "review.json": ctx.redactor.text(JSON.stringify({ ticket: run.ticket, verdict: run.verdict, head, base })),
    });
    const turn = await sandbox.claude(factory.emit("risk-prompt", run, {}));
    if (turn.kind !== "result") throw new StepFailure("Missing independent assessment");
    return ratingsSchema.parse(JSON.parse(ctx.redactor.text(JSON.stringify(turn.result.ratings))));
  });
  const used = (await ctx.db.getStep(step.id))?.models_used;
  if (!used?.length || used.some((model) => reviewerFamily(model) !== reviewerFamily(review.model)))
    throw new StepFailure("Independent reviewer model family could not be verified");
  const report = assessRisk(factory, review, head, base, evidence, ratings, authors);
  await ctx.pushBroker.fenced(run.id, fenceOf(step), async (current) => {
    await ctx.db.updateRun(run.id, { pr: { ...current.pr, risk: report } });
  });
  return report;
}
