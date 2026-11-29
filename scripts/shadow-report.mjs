#!/usr/bin/env node
/**
 * Summarize shadow-mode OCR + agy code review artifacts stored under
 * <dataDir>/runs/<runId>/shadow-review/<stepId>.json.
 *
 * Usage: node scripts/shadow-report.mjs [--data-dir PATH]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

let dataDir = process.env.FACTORY_DATA_DIR || resolve("deploy/data");
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--data-dir" && process.argv[i + 1]) {
    dataDir = resolve(process.argv[++i]);
  }
}

const runsDir = join(dataDir, "runs");
if (!existsSync(runsDir)) {
  console.log(`No runs directory at ${runsDir}`);
  process.exit(0);
}

const rows = [];
for (const runId of readdirSync(runsDir).sort()) {
  const srDir = join(runsDir, runId, "shadow-review");
  if (!existsSync(srDir)) continue;
  for (const file of readdirSync(srDir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    try {
      const data = JSON.parse(readFileSync(join(srDir, file), "utf8"));
      rows.push(data);
    } catch {
      // Ignore malformed files.
    }
  }
}

if (rows.length === 0) {
  console.log(`No shadow-review artifacts found under ${runsDir}`);
  process.exit(0);
}

console.log("| Run | Step | Primary | Shadow | Status | Batches | Time (s) | Tokens | Failing checks |");
console.log("|---|---|---|---|---|---:|---:|---:|---:|");
for (const r of rows) {
  const sr = r.shadow_review ?? {};
  const batches = Array.isArray(sr.batches) ? sr.batches : [];
  const okCount = batches.filter((b) => b.ok).length;
  const fails = (sr.checks ?? []).filter((c) => c.result === "fail").length;
  console.log(
    `| ${r.run_id} | ${r.step_id} | ${r.primary_verdict} | ${sr.verdict ?? "-"} | ${sr.status ?? "-"} | ${okCount}/${batches.length} | ${sr.duration_s ?? 0} | ${sr.total_tokens ?? 0} | ${fails} |`,
  );
}

console.log("\n## Unique shadow findings (primary passed, shadow failed)\n");
const disagreements = rows.filter((r) => r.primary_verdict === "pass" && r.shadow_review?.verdict === "fail");
if (disagreements.length === 0) {
  console.log("None yet.");
} else {
  for (const r of disagreements) {
    console.log(`### ${r.run_id} / ${r.step_id} (${r.head_sha?.slice(0, 7) ?? ""})`);
    for (const c of r.shadow_review.checks ?? []) {
      if (c.result !== "fail") continue;
      console.log(`- **${c.name}**: ${c.detail ?? ""}`);
    }
    console.log("");
  }
}
