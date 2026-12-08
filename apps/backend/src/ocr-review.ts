/**
 * Secondary code review pass inside VERIFY using Open Code Review (`ocr`) rule
 * delegation and batched headless `agy` runs.
 *
 * In `shadow` mode, failures are captured in the returned `ShadowReviewResult`
 * and never alter or fail the primary VERIFY verdict.
 */
import { existsSync, readFileSync } from "node:fs";

import { shellQuote } from "./claude.js";
import type { CodeReviewConfig } from "./config.js";
import type { CommandResult } from "./ctx.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.ocr-review");

export const DEFAULT_AGY_AUTH_FILE = "/run/factory-agy-auth/antigravity-oauth-token";
export const LOCKFILE_RE = /(^|\/)(bun\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const SANDBOX_SCHEMA_PATH = "/workspace/schemas/verify.result.schema.json";
const SANDBOX_DIFF_DIR = "/workspace/.factory/ocr-diffs";
const SANDBOX_AUTH_STAGE = "/workspace/.factory/.agy-oauth-stage";
const SANDBOX_AUTH_REL = ".gemini/antigravity-cli/antigravity-oauth-token";

export interface OcrRuleGroup {
  source: string;
  pattern: string;
  rule: string;
  files: Array<string>;
}

export interface ReviewBatch {
  label: string;
  source: string;
  pattern: string;
  rule: string;
  files: Array<string>;
  lines: number;
}

export interface ReviewCheck {
  name: string;
  result: "pass" | "fail" | "skipped";
  detail?: string;
}

export interface BatchRunResult {
  index: number;
  label: string;
  files: Array<string>;
  lines: number;
  ok: boolean;
  verdict: "pass" | "fail" | "error";
  tamperCheck?: string;
  summary?: string;
  checks: Array<ReviewCheck>;
  durationS: number;
  totalTokens: number | null;
  error?: string;
}

export interface ShadowReviewResult {
  mode: "shadow" | "enforce";
  provider: "agy-ocr";
  model: string;
  status: "ok" | "partial" | "error" | "skipped";
  verdict: "pass" | "fail" | "error";
  summary: string;
  checks: Array<ReviewCheck>;
  batches: Array<{
    label: string;
    files: Array<string>;
    lines: number;
    ok: boolean;
    verdict: "pass" | "fail" | "error";
    duration_s: number;
    total_tokens: number | null;
    error?: string;
  }>;
  duration_s: number;
  total_tokens: number;
  error?: string;
}

export interface ReviewSandbox {
  sh(command: string, envs?: Record<string, string> | null, timeoutS?: number): Promise<CommandResult>;
  upload(path: string, data: Uint8Array, mode?: number): Promise<void>;
  restoreRepo(sha: string): Promise<void>;
  remainingS(): number;
}

/** Parse `git diff --numstat` into changed line counts (added + deleted) per file path. */
export function parseNumstat(output: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    let filePath = parts.slice(2).join("\t").trim();
    // Handle rename notation: `dir/{old => new}/file` or `old => new`.
    if (filePath.includes(" => ")) {
      filePath = filePath.replaceAll(/\{[^{}]* => ([^{}]*)\}/g, "$1");
      if (filePath.includes(" => ")) filePath = filePath.split(" => ").pop()!.trim();
    }
    counts.set(filePath, (counts.get(filePath) ?? 0) + added + deleted);
  }
  return counts;
}

/** Parse `ocr delegate rule --format json` stdout into rule groups; falls back to a single default group. */
export function parseOcrRuleGroups(jsonText: string, fallbackFiles: ReadonlyArray<string>): Array<OcrRuleGroup> {
  const parsed = JSON.parse(jsonText) as {
    groups?: Array<{ source?: string; pattern?: string; rule?: string; files?: Array<string> }>;
  };
  const rawGroups = Array.isArray(parsed?.groups) ? parsed.groups : [];
  const groups: Array<OcrRuleGroup> = [];
  for (const g of rawGroups) {
    const files = Array.isArray(g.files)
      ? g.files.filter((f): f is string => typeof f === "string" && f.length > 0)
      : [];
    if (files.length === 0) continue;
    groups.push({
      source: typeof g.source === "string" && g.source ? g.source : "system",
      pattern: typeof g.pattern === "string" && g.pattern ? g.pattern : "default",
      rule: typeof g.rule === "string" ? g.rule : "",
      files,
    });
  }
  if (groups.length === 0 && fallbackFiles.length > 0) {
    return [{ source: "system", pattern: "default", rule: "", files: [...fallbackFiles] }];
  }
  return groups;
}

/**
 * Split each OCR rule group into batches bounded by BOTH `maxFiles` and `maxLines`.
 * A single file larger than `maxLines` runs alone in its own batch.
 */
export function buildBatches(
  groups: ReadonlyArray<OcrRuleGroup>,
  lineCounts: ReadonlyMap<string, number>,
  maxFiles: number,
  maxLines: number,
): Array<ReviewBatch> {
  const safeMaxFiles = Math.max(1, maxFiles);
  const safeMaxLines = Math.max(1, maxLines);
  const out: Array<ReviewBatch> = [];

  for (const g of groups) {
    const chunks: Array<{ files: Array<string>; lines: number }> = [];
    let currentFiles: Array<string> = [];
    let currentLines = 0;

    for (const file of g.files) {
      const fileLines = lineCounts.get(file) ?? 0;
      const wouldExceedFiles = currentFiles.length >= safeMaxFiles;
      const wouldExceedLines = currentFiles.length > 0 && currentLines + fileLines > safeMaxLines;
      if (wouldExceedFiles || wouldExceedLines) {
        chunks.push({ files: currentFiles, lines: currentLines });
        currentFiles = [];
        currentLines = 0;
      }
      currentFiles.push(file);
      currentLines += fileLines;
    }
    if (currentFiles.length > 0) {
      chunks.push({ files: currentFiles, lines: currentLines });
    }

    const total = chunks.length;
    chunks.forEach((chunk, idx) => {
      const suffix = total > 1 ? ` (${idx + 1}/${total})` : "";
      out.push({
        label: `${g.source}:${g.pattern}${suffix}`,
        source: g.source,
        pattern: g.pattern,
        rule: g.rule,
        files: chunk.files,
        lines: chunk.lines,
      });
    });
  }

  return out;
}

export function buildBatchPrompt(opts: {
  baseSha: string;
  headSha: string;
  allFiles: ReadonlyArray<string>;
  batch: ReviewBatch;
  batchIndex: number;
  totalBatches: number;
}): string {
  const range = `${opts.baseSha}..${opts.headSha}`;
  const ruleBlock = opts.batch.rule.trim()
    ? [
        `2. The Open Code Review rule group resolved for these files (\`${opts.batch.source}:${opts.batch.pattern}\`):`,
        "```markdown",
        opts.batch.rule.trim(),
        "```",
      ]
    : ["2. General repository coding standards and invariants."];

  return [
    `You are the adversarial code review agent of the software factory, reviewing batch ${opts.batchIndex}/${opts.totalBatches} (${opts.batch.label}).`,
    `Review the git range ${range} (head commit SHA: ${opts.headSha}).`,
    `Do NOT modify any files or run tests.`,
    `Full PR changed files for cross-file context (${opts.allFiles.length} total): ${opts.allFiles.join(", ")}.`,
    `YOUR ASSIGNED FILES FOR THIS BATCH (${opts.batch.files.length} files, ~${opts.batch.lines} changed lines — inspect 100% of these diffs carefully; you may read other PR files only when needed to verify a cross-file call site or invariant):`,
    ...opts.batch.files.map((f) => `- ${f}`),
    `For any assigned file whose diff exceeds ~150 lines, write it to a temp file with \`git --no-pager diff --no-ext-diff --no-textconv --no-color --output="${SANDBOX_DIFF_DIR}/<safe-name>.diff" ${range} -- "<path>"\` and read that file in chunks so tool output truncation never hides middle lines.`,
    `Apply BOTH:`,
    `1. Adversarial correctness, security, data-flow, edge-case, and test-tampering review on your assigned files.`,
    ...ruleBlock,
    `Group findings by severity: Critical/High (real defects that must be fixed -> verdict: "fail"), Medium (important issues -> report with file:line and fix), Low (omit unless clearly valuable). Discard likely false positives.`,
    `Return JSON matching verify.result.schema.json with commit_sha "${opts.headSha}" and evidence [].`,
  ].join("\n");
}

export interface ParsedAgyOutput {
  ok: boolean;
  verdict: "pass" | "fail" | "error";
  tamperCheck?: string;
  summary?: string;
  checks: Array<ReviewCheck>;
  durationS?: number;
  totalTokens: number | null;
  error?: string;
}

/** Parse `agy --output-format json` stdout/stderr into a structured batch result. */
export function parseAgyOutput(stdout: string, stderr: string, exitCode: number): ParsedAgyOutput {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let parsed: Record<string, any> | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const candidate = JSON.parse(lines[i]!);
      if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, any>;
        break;
      }
    } catch {
      // Ignore non-JSON diagnostic lines.
    }
  }

  const totalTokens = typeof parsed?.usage?.total_tokens === "number" ? parsed.usage.total_tokens : null;
  const durationS =
    typeof parsed?.duration_seconds === "number" ? Number(parsed.duration_seconds.toFixed(1)) : undefined;

  if (parsed?.status === "SUCCESS" && parsed.structured_output && typeof parsed.structured_output === "object") {
    const out = parsed.structured_output as Record<string, any>;
    const checks: Array<ReviewCheck> = Array.isArray(out.checks)
      ? out.checks
          .filter((c: unknown): c is Record<string, unknown> => c !== null && typeof c === "object")
          .map((c) => ({
            name: String(c.name ?? "check"),
            result: c.result === "fail" ? "fail" : c.result === "skipped" ? "skipped" : "pass",
            ...(typeof c.detail === "string" ? { detail: c.detail } : {}),
          }))
      : [];
    const verdict = out.verdict === "fail" || out.tamper_check === "suspicious" ? "fail" : "pass";
    return {
      ok: true,
      verdict,
      tamperCheck: typeof out.tamper_check === "string" ? out.tamper_check : undefined,
      summary: typeof out.summary === "string" ? out.summary : undefined,
      checks,
      durationS,
      totalTokens,
    };
  }

  const errMsg =
    (typeof parsed?.error === "string" && parsed.error) ||
    stderr.trim().slice(0, 300) ||
    `agy exited ${exitCode} without structured output`;
  return {
    ok: false,
    verdict: "error",
    checks: [],
    durationS,
    totalTokens,
    error: errMsg,
  };
}

/** Merge per-batch results into a single ShadowReviewResult. */
export function mergeBatchResults(
  cfg: CodeReviewConfig,
  results: ReadonlyArray<BatchRunResult>,
  wallS: number,
): ShadowReviewResult {
  const okBatches = results.filter((b) => b.ok);
  const failedBatches = results.filter((b) => !b.ok);
  const failVerdicts = okBatches.filter((b) => b.verdict === "fail");
  const totalTokens = results.reduce((acc, b) => acc + (b.totalTokens ?? 0), 0);

  const checks: Array<ReviewCheck> = [];
  for (const b of results) {
    if (!b.ok) {
      checks.push({
        name: `[${b.label}] batch-error`,
        result: "fail",
        detail: `Files: ${b.files.join(", ")}. Error: ${b.error ?? "unknown error"}`,
      });
      continue;
    }
    for (const c of b.checks) {
      checks.push({
        ...c,
        name: `[${b.label}] ${c.name}`,
      });
    }
  }

  const status: ShadowReviewResult["status"] =
    failedBatches.length === 0 ? "ok" : okBatches.length === 0 ? "error" : "partial";
  const verdict: ShadowReviewResult["verdict"] =
    failVerdicts.length > 0 ? "fail" : failedBatches.length > 0 ? "error" : "pass";

  const summary = `${okBatches.length}/${results.length} batches ok (${failVerdicts.length} fail, ${okBatches.length - failVerdicts.length} pass)`;
  return {
    mode: cfg.mode,
    provider: cfg.provider,
    model: cfg.model,
    status,
    verdict,
    summary,
    checks,
    batches: results.map((b) => ({
      label: b.label,
      files: b.files,
      lines: b.lines,
      ok: b.ok,
      verdict: b.verdict,
      duration_s: b.durationS,
      total_tokens: b.totalTokens,
      ...(b.error ? { error: b.error } : {}),
    })),
    duration_s: Number(wallS.toFixed(1)),
    total_tokens: totalTokens,
    ...(failedBatches.length > 0 ? { error: `${failedBatches.length} batch(es) failed` } : {}),
  };
}

/** Build the shell command to run one `agy` review batch inside the sandbox. */
export function agyBatchCommand(model: string, prompt: string, printTimeoutS: number): string {
  const args = [
    "agy",
    "--output-format",
    "json",
    "--model",
    model,
    "--dangerously-skip-permissions",
    "--print-timeout",
    `${Math.max(15, Math.trunc(printTimeoutS))}s`,
    "--json-schema",
    SANDBOX_SCHEMA_PATH,
    `-p=${prompt}`,
  ];
  return `cd /workspace/repo && ${args.map(shellQuote).join(" ")}`;
}

/** Resolve the host path to the agy OAuth token file, if present. */
export function resolveAgyAuthFile(): string | null {
  const configured = process.env.FACTORY_AGY_AUTH_FILE;
  if (configured !== undefined) return configured && existsSync(configured) ? configured : null;
  return existsSync(DEFAULT_AGY_AUTH_FILE) ? DEFAULT_AGY_AUTH_FILE : null;
}

export async function runOcrReview(
  sb: ReviewSandbox,
  opts: {
    cfg: CodeReviewConfig;
    baseSha: string;
    headSha: string;
    changedFiles: ReadonlyArray<string>;
    authFile?: string | null;
  },
): Promise<ShadowReviewResult> {
  const { cfg, baseSha, headSha } = opts;
  const startedMs = Date.now();
  const reviewFiles = opts.changedFiles.filter((f) => !LOCKFILE_RE.test(f));

  if (reviewFiles.length === 0) {
    return {
      mode: cfg.mode,
      provider: cfg.provider,
      model: cfg.model,
      status: "ok",
      verdict: "pass",
      summary: "no reviewable files (lockfiles only)",
      checks: [],
      batches: [],
      duration_s: 0,
      total_tokens: 0,
    };
  }

  const authPath = opts.authFile !== undefined ? opts.authFile : resolveAgyAuthFile();
  if (!authPath || !existsSync(authPath)) {
    const msg = "agy OAuth token file not found (set FACTORY_AGY_AUTH_FILE)";
    log.warning(`ocr-review skipped: ${msg}`);
    return {
      mode: cfg.mode,
      provider: cfg.provider,
      model: cfg.model,
      status: "skipped",
      verdict: "error",
      summary: msg,
      checks: [],
      batches: [],
      duration_s: 0,
      total_tokens: 0,
      error: msg,
    };
  }

  const tokenBytes = readFileSync(authPath);
  await sb.restoreRepo(headSha);

  // Stage auth token into the sandbox user's own $HOME with 0600 permissions, then always remove it.
  // OpenSandbox execd expects decimal-encoded octal (644), not JS octal (0o644 === 420).
  await sb.upload(SANDBOX_AUTH_STAGE, tokenBytes, 644);
  const setupAuth = await sb.sh(
    `mkdir -p "$HOME/.gemini/antigravity-cli" ${shellQuote(SANDBOX_DIFF_DIR)} && ` +
      `cp ${shellQuote(SANDBOX_AUTH_STAGE)} "$HOME/${SANDBOX_AUTH_REL}" && ` +
      `chmod 600 "$HOME/${SANDBOX_AUTH_REL}" && rm -f ${shellQuote(SANDBOX_AUTH_STAGE)}`,
    null,
    60,
  );
  if (setupAuth.exitCode !== 0) {
    await sb.sh(`rm -f ${shellQuote(SANDBOX_AUTH_STAGE)} "$HOME/${SANDBOX_AUTH_REL}"`, null, 30).catch(() => undefined);
    const err = `failed to stage agy auth: ${setupAuth.stderr.trim().slice(0, 200)}`;
    return {
      mode: cfg.mode,
      provider: cfg.provider,
      model: cfg.model,
      status: "error",
      verdict: "error",
      summary: err,
      checks: [],
      batches: [],
      duration_s: Number(((Date.now() - startedMs) / 1000).toFixed(1)),
      total_tokens: 0,
      error: err,
    };
  }

  try {
    // 1. Collect per-file changed line counts so batches respect maxLinesPerBatch.
    const numstat = await sb.sh(
      `cd /workspace/repo && git --no-pager diff --numstat ${shellQuote(`${baseSha}..${headSha}`)}`,
      null,
      60,
    );
    const lineCounts = numstat.exitCode === 0 ? parseNumstat(numstat.stdout) : new Map<string, number>();

    // 2. Resolve OCR rule groups (using repo's rule_file if present, else built-in rules).
    const ruleCheck = await sb.sh(`test -f ${shellQuote(`/workspace/repo/${cfg.ruleFile}`)}`, null, 30);
    const ocrArgs = [
      "ocr",
      "delegate",
      "rule",
      "--format",
      "json",
      ...(ruleCheck.exitCode === 0 ? ["--rule", cfg.ruleFile] : []),
      ...reviewFiles,
    ];
    const ocrRes = await sb.sh(`cd /workspace/repo && ${ocrArgs.map(shellQuote).join(" ")}`, null, 120);
    let groups: Array<OcrRuleGroup>;
    if (ocrRes.exitCode === 0 && ocrRes.stdout.trim()) {
      try {
        groups = parseOcrRuleGroups(ocrRes.stdout, reviewFiles);
      } catch (error) {
        log.warning(
          `ocr-review: could not parse ocr output (${(error as Error).message}); falling back to default group`,
        );
        groups = [{ source: "system", pattern: "default", rule: "", files: reviewFiles }];
      }
    } else {
      log.warning(`ocr-review: ocr delegate exited ${ocrRes.exitCode}; falling back to default group`);
      groups = [{ source: "system", pattern: "default", rule: "", files: reviewFiles }];
    }

    const batches = buildBatches(groups, lineCounts, cfg.maxFilesPerBatch, cfg.maxLinesPerBatch);
    const results = new Array<BatchRunResult>(batches.length);
    let nextIdx = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= batches.length) return;
        const batch = batches[idx]!;
        const budgetS = Math.max(30, Math.min(cfg.batchTimeoutS, Math.floor(sb.remainingS() - 120)));
        const printTimeoutS = Math.max(15, budgetS - 15);
        const prompt = buildBatchPrompt({
          baseSha,
          headSha,
          allFiles: reviewFiles,
          batch,
          batchIndex: idx + 1,
          totalBatches: batches.length,
        });
        const batchStart = Date.now();
        try {
          const cmdRes = await sb.sh(agyBatchCommand(cfg.model, prompt, printTimeoutS), { CI: "1" }, budgetS);
          const parsed = parseAgyOutput(cmdRes.stdout, cmdRes.stderr, cmdRes.exitCode);
          results[idx] = {
            index: idx + 1,
            label: batch.label,
            files: batch.files,
            lines: batch.lines,
            ok: parsed.ok,
            verdict: parsed.verdict,
            tamperCheck: parsed.tamperCheck,
            summary: parsed.summary,
            checks: parsed.checks,
            durationS: parsed.durationS ?? Number(((Date.now() - batchStart) / 1000).toFixed(1)),
            totalTokens: parsed.totalTokens,
            error: parsed.error,
          };
        } catch (error) {
          results[idx] = {
            index: idx + 1,
            label: batch.label,
            files: batch.files,
            lines: batch.lines,
            ok: false,
            verdict: "error",
            checks: [],
            durationS: Number(((Date.now() - batchStart) / 1000).toFixed(1)),
            totalTokens: null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    };

    const workers = Math.min(cfg.batchConcurrency, Math.max(1, batches.length));
    await Promise.all(Array.from({ length: workers }, () => worker()));

    const wallS = (Date.now() - startedMs) / 1000;
    return mergeBatchResults(cfg, results, wallS);
  } finally {
    await sb
      .sh(
        `rm -rf "$HOME/${SANDBOX_AUTH_REL}" ${shellQuote(SANDBOX_AUTH_STAGE)} ${shellQuote(SANDBOX_DIFF_DIR)}`,
        null,
        30,
      )
      .catch(() => undefined);
  }
}
