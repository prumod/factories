#!/usr/bin/env node
/**
 * Runs the Playwright suite as parallel shards. The seeded specs share one database and one server and run
 * one test at a time (playwright.config.ts), so a single run is bound by them. Each shard here is a
 * `playwright test --shard=i/N` with its own server port, data directory and database, so the shards do not
 * share state. Needs FACTORY_TEST_DATABASE_URL (apps/backend/test/with-postgres.sh).
 *   E2E_SHARDS=8 node ../backend/test/e2e/shards.mjs [playwright args]  (run from apps/browser)
 * Default shard count: min(8, CPU cores).
 */
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const base = process.env.FACTORY_TEST_DATABASE_URL;
if (!base) throw new Error("FACTORY_TEST_DATABASE_URL is not set: run under apps/backend/test/with-postgres.sh");
const shards = Number(process.env.E2E_SHARDS ?? Math.min(8, availableParallelism()));
const firstPort = Number(process.env.E2E_PORT ?? 4173);
const workers = Math.max(2, Math.floor(availableParallelism() / shards));
const args = process.argv.slice(2);

const url = (name) => {
  const u = new URL(base);
  u.pathname = `/${name}`;
  return u.toString();
};

const results = await Promise.all(
  Array.from({ length: shards }, async (_, i) => {
    const database = `factory_e2e_${i}`;
    const made = spawnSync("psql", [base, "-qAtc", `CREATE DATABASE ${database}`]);
    if (made.status !== 0) throw new Error(`could not create ${database}: ${made.stderr}`);
    const env = {
      ...process.env,
      FACTORY_TEST_DATABASE_URL: url(database),
      E2E_PORT: String(firstPort + i),
      E2E_DATA_DIR: join(tmpdir(), `factory-e2e-data-${i}`),
    };
    const out = [];
    const child = spawn("npx", ["playwright", "test", `--output=test-results/shard-${i}`, `--workers=${workers}`, ...(shards > 1 ? [`--shard=${i + 1}/${shards}`] : []), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => out.push(d));
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { i, code, out: Buffer.concat(out).toString() };
  }),
);

for (const { i, code, out } of results) {
  console.log(`\n===== shard ${i + 1}/${shards}: ${code === 0 ? "passed" : "FAILED"} =====`);
  // A passing shard prints its summary only; a failing one its whole log.
  console.log(code === 0 ? out.trimEnd().split("\n").slice(-3).join("\n") : out);
}
process.exit(results.every((r) => r.code === 0) ? 0 : 1);
