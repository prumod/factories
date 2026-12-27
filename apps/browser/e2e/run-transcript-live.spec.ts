/** Live polling of a running try's transcript uses incremental delta requests and handles truncation cleanly. */
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { Transcript } from "./transcripts";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl, workerDataDir } from "./world";

test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC", locale: "en-US" });
test.use({ baseURL: workerBaseUrl() });

const seed = new Seed({ databaseUrl: workerDatabaseUrl(), dataDir: workerDataDir(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60 * 1000;

function findTranscriptFile(runId: string): string {
  const dir = join(workerDataDir(), "runs", runId, "transcripts");
  const entry = readdirSync(dir).find((name) => name.endsWith(".jsonl"));
  if (!entry) throw new Error(`no transcript file in ${dir}`);
  return join(dir, entry);
}

test("a running try polls with ?cursor=, pairs tool results across polls, updates Raw, and reloads on truncation", async ({
  page,
}) => {
  const start = new Date(Date.now() - 5 * MIN);
  const initialTranscript = new Transcript()
    .say("Starting live work.")
    .at("2026-11-19T10:00:00.000Z")
    .call("toolu_live_1", "Bash", { command: "npm test -- live" })
    .toString();

  const runId = await seed.add({
    number: 399,
    title: "Live incremental transcript",
    startedAt: start,
    history: [
      {
        state: "implement",
        at: start,
        tries: [
          {
            status: "running",
            startedAt: start,
            transcript: initialTranscript,
          },
        ],
      },
    ],
  });

  const deltaResponses: Array<{ url: string; mode: string | null }> = [];
  page.on("response", async (response) => {
    if (!response.url().includes("/transcript")) return;
    try {
      const json: unknown = await response.json();
      const mode =
        typeof json === "object" && json !== null && "mode" in json && typeof json.mode === "string" ? json.mode : null;
      deltaResponses.push({ url: response.url(), mode });
    } catch {
      // Ignore aborted responses during teardown.
    }
  });

  await page.goto(`/runs/${runId}`);
  await signInOnGitHub(page, ALLOWED.login);
  await page.getByRole("list", { name: "Phases" }).getByRole("button", { name: "Implement workers" }).click();
  await page.getByRole("button", { name: /^implementer try 1\b/ }).click();
  const panel = page.getByRole("region", { name: "Try" });
  await panel.getByRole("tab", { name: "Transcript" }).click();
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  await expect(tab.getByText("Starting live work.")).toBeVisible();
  const bashRow = tab.getByRole("button", { name: /^Bash\b.*npm test -- live/ });
  await expect(bashRow).toBeVisible();

  // Append the tool_result (pairing with the earlier poll's tool_use) and a follow-up message.
  const transcriptPath = findTranscriptFile(runId);
  const appendedLines = new Transcript()
    .at("2026-11-19T10:00:08.000Z")
    .result("toolu_live_1", "4 passing live tests", {
      output: { stdout: "4 passing live tests", stderr: "", interrupted: false },
    })
    .say("All live tests passed.")
    .jsonl.slice(1);
  appendFileSync(transcriptPath, `${appendedLines.join("\n")}\n`);

  await expect(tab.getByText("All live tests passed.")).toBeVisible({ timeout: 10_000 });
  await expect(bashRow).toContainText("8s");
  await bashRow.click();
  await expect(tab.getByRole("region", { name: "Output of npm test -- live" })).toContainText("4 passing live tests");

  // Raw tab shows all merged lines too (init + say + call + result + say = 5 lines).
  await panel.getByRole("tab", { name: "Raw" }).click();
  const rawItems = panel
    .getByRole("tabpanel", { name: "Raw" })
    .getByRole("list", { name: "Stored lines" })
    .getByRole("listitem");
  await expect(rawItems).toHaveCount(5);

  // Truncate and replace the file: the next poll receives a full reload, never a mix.
  await panel.getByRole("tab", { name: "Transcript" }).click();
  writeFileSync(transcriptPath, new Transcript().say("Fresh transcript after reset.").toString());
  await expect(tab.getByText("Fresh transcript after reset.")).toBeVisible({ timeout: 10_000 });

  const firstPoll = deltaResponses[0];
  const cursorDeltas = deltaResponses.filter((entry) => entry.url.includes("?cursor=") && entry.mode === "delta");
  const fullReloads = deltaResponses.filter((entry) => entry.url.includes("?cursor=") && entry.mode === "full");

  await expect(tab.getByText("Starting live work.")).toHaveCount(0);
  expect(firstPoll?.url.endsWith("/transcript")).toBe(true);
  expect(firstPoll?.mode).toBeNull();
  expect(cursorDeltas.length).toBeGreaterThan(0);
  expect(fullReloads.length).toBeGreaterThan(0);
});
