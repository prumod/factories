/** The Transcript tab renders the events the backend read: another Agent provider's, and every session of a resumed step. */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { Transcript } from "./transcripts";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl, workerDataDir } from "./world";

test.describe.configure({ mode: "serial" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), dataDir: workerDataDir(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60 * 1000;

async function openTranscript(page: Page, transcript: string, provider: "claude" | "agy") {
  const start = new Date(Date.now() - 30 * MIN);
  const at = (ms: number) => new Date(start.getTime() + ms);
  const id = await seed.add({
    number: 302,
    title: "Read every provider",
    startedAt: start,
    history: [
      {
        state: "implement",
        at: at(MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: at(MIN),
            finishedAt: at(11 * MIN),
            outcome: { ok: true, reason: "done" },
            provider,
            transcript,
          },
        ],
      },
      { state: "verify", at: at(12 * MIN) },
    ],
  });
  await page.goto(`/runs/${id}`);
  await signInOnGitHub(page, ALLOWED.login);
  await page.getByRole("list", { name: "Phases" }).getByRole("button", { name: "Implement workers" }).click();
  await page.getByRole("button", { name: /^implementer try 1\b/ }).click();
  const panel = page.getByRole("region", { name: "Try" });
  await panel.getByRole("tab", { name: "Transcript" }).click();
  return panel;
}

test("an agy transcript renders its message, tool call and finish line", async ({ page }) => {
  const update = (step_index: number, state: string, step_type: string, fields: Record<string, unknown>) => ({
    event: "step_update",
    conversation_id: "main",
    step_update: { conversation_id: "main", step_index, state, step_type, ...fields },
  });
  const tool = { name: "run_command", parameters: { command: "npm test" } };
  const transcript = [
    { event: "init", conversation_id: "main", init: { model: "e2e-agy-model" } },
    update(0, "ACTIVE", "agent_response", { text_delta: "Running the tests." }),
    update(1, "ACTIVE", "tool", { tool_name: "run_command", tool_info: tool }),
    update(1, "DONE", "tool", {
      tool_name: "run_command",
      duration_seconds: 2,
      tool_info: { ...tool, output: "1 passing" },
    }),
    {
      event: "result",
      conversation_id: "main",
      result: { status: "SUCCESS", response: "done", num_turns: 2, duration_seconds: 5 },
    },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");
  const panel = await openTranscript(page, `${transcript}\n`, "agy");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  await expect(tab.getByText("Running the tests.")).toBeVisible();
  const row = tab.getByRole("button", { name: /^run_command\b.*npm test/ });
  await expect(row).toContainText("2s");
  await row.click();
  await expect(tab.getByText("1 passing")).toBeVisible();
  await expect(tab.getByRole("region", { name: "Result" })).toHaveText("Finished: SUCCESS · 2 turns · 5s");
});

test("a resumed step's transcript shows a Finished line after each session", async ({ page }) => {
  const session = (text: string) => new Transcript().say(text).done(text).toString();
  const panel = await openTranscript(page, session("First session.") + session("Second session."), "claude");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  await expect(tab.getByRole("region", { name: "Result" })).toHaveCount(2);
  await expect(tab.getByRole("region", { name: "Result" }).nth(0)).toContainText("Finished: success");
  await expect(tab.getByRole("region", { name: "Result" }).nth(1)).toContainText("Finished: success");
  const [first, finished, second] = await Promise.all(
    [
      tab.getByText("First session."),
      tab.getByRole("region", { name: "Result" }).nth(0),
      tab.getByText("Second session."),
    ].map(async (l) => (await l.boundingBox())!),
  );
  expect(finished!.y, "the first session's finish line follows its message").toBeGreaterThan(first!.y);
  expect(second!.y, "the second session starts after that line").toBeGreaterThan(finished!.y);
});
