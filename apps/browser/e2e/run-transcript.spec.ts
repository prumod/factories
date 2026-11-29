/** A try's transcript: the try panel's Transcript and Raw tabs, and the timeline's tool ticks and subagent lanes (issue #25). */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { Transcript } from "./transcripts";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl, workerDataDir } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC", locale: "en-US" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), dataDir: workerDataDir(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

/** A run whose IMPLEMENT step ran one try, with `transcript` and `stderr` stored for it. */
async function implementRun({ transcript, stderr }: { transcript?: string; stderr?: string }) {
  const start = ago(30 * MIN);
  return seed.add({
    number: 301,
    title: "Guard empty uploads",
    startedAt: start,
    history: [
      {
        state: "implement",
        at: after(start, 1 * MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 1 * MIN),
            finishedAt: after(start, 11 * MIN),
            outcome: { ok: true, reason: "guarded" },
            transcript,
            stderr,
          },
        ],
      },
      { state: "verify", at: after(start, 12 * MIN) },
    ],
  });
}

/** Open the run and its implementer's first try, on the `tab` tab of the try panel. */
async function openTry(page: Page, id: string, tab: string) {
  await page.goto(`/runs/${id}`);
  await signInOnGitHub(page, ALLOWED.login);
  await page.getByRole("list", { name: "Phases" }).getByRole("button", { name: "Implement workers" }).click();
  await page.getByRole("button", { name: /^implementer try 1\b/ }).click();
  const panel = page.getByRole("region", { name: "Try" });
  await panel.getByRole("tab", { name: tab }).click();
  return panel;
}

const UPLOAD_OLD = "export function upload(file: File) {\n  return store.put(file);\n}\n";

/** An implementer that reads the plan, runs the tests, edits a file and reports. */
function implementTranscript() {
  return new Transcript()
    .say("## Approach\n\nI will **guard** the upload handler against empty files.")
    .call("toolu_bash_1", "Bash", { command: "npm test -- upload", description: "Run the upload tests" })
    .result("toolu_bash_1", "FAIL test/upload.test.ts\n  1 failing: rejects an empty upload", {
      output: {
        stdout: "FAIL test/upload.test.ts\n  1 failing: rejects an empty upload",
        stderr: "",
        interrupted: false,
      },
    })
    .call("toolu_edit_1", "Edit", {
      file_path: "/workspace/repo/src/upload.ts",
      old_string: "  return store.put(file);",
      new_string: "  if (file.size === 0) throw new EmptyUpload();\n  return store.put(file);",
    })
    .result("toolu_edit_1", "The file /workspace/repo/src/upload.ts has been updated.", {
      output: {
        filePath: "/workspace/repo/src/upload.ts",
        oldString: "  return store.put(file);",
        newString: "  if (file.size === 0) throw new EmptyUpload();\n  return store.put(file);",
        originalFile: UPLOAD_OLD,
      },
    })
    .say("The handler now rejects empty uploads.")
    .done("The handler now rejects empty uploads.");
}

test("the Transcript tab shows the agent's messages and one row per tool call; a Bash row opens on its output, an Edit row on its diff", async ({
  page,
}) => {
  const id = await implementRun({ transcript: implementTranscript().toString() });
  const panel = await openTry(page, id, "Transcript");

  const transcript = panel.getByRole("tabpanel", { name: "Transcript" });
  // Messages are Markdown: the heading is a heading, the bold word is bold.
  await expect(transcript.getByRole("heading", { name: "Approach" })).toBeVisible();
  await expect(transcript.getByText("I will guard the upload handler against empty files.")).toBeVisible();
  await expect(transcript.getByRole("strong")).toHaveText("guard");
  await expect(transcript.getByText("The handler now rejects empty uploads.")).toBeVisible();
  // The closing result line: how the run ended, its turns and its length.
  await expect(transcript.getByRole("region", { name: "Result" })).toHaveText(
    "Finished: success · 4 turns · 1m 35s · $0.12",
  );

  // One closed row per tool call, named by its tool and what it did.
  const rows = transcript.getByRole("button", { expanded: false });
  await expect(rows).toHaveCount(2);
  const bash = transcript.getByRole("button", { name: /^Bash\b.*npm test -- upload/ });
  const edit = transcript.getByRole("button", { name: /^Edit\b.*src\/upload\.ts/ });
  for (const row of [bash, edit]) {
    await expect(row).toHaveAttribute("aria-expanded", "false");
    await expect(row).not.toHaveAttribute("aria-disabled");
    await expect(row).not.toHaveAttribute("aria-pressed");
  }
  await expect(transcript.getByText("1 failing: rejects an empty upload")).toBeHidden();

  // Enter opens the Bash row on the command's output, and focus stays on the row.
  await bash.focus();
  await page.keyboard.press("Enter");
  await expect(bash).toHaveAttribute("aria-expanded", "true");
  await expect(bash).toBeFocused();
  await expect(transcript.getByRole("region", { name: "Output of npm test -- upload" })).toContainText(
    "1 failing: rejects an empty upload",
  );

  // Space opens the Edit row on a diff of the change.
  await edit.focus();
  await page.keyboard.press(" ");
  await expect(edit).toHaveAttribute("aria-expanded", "true");
  await expect(edit).toBeFocused();
  const diff = transcript.getByRole("region", { name: "Changes to src/upload.ts" });
  await expect(diff).toContainText("if (file.size === 0) throw new EmptyUpload();");
  await expect(diff).toContainText("1 addition");
  await expect(diff).toContainText("0 deletions");

  // Enter closes the Bash row again.
  await bash.focus();
  await page.keyboard.press("Enter");
  await expect(bash).toHaveAttribute("aria-expanded", "false");
  await expect(transcript.getByText("1 failing: rejects an empty upload")).toBeHidden();
});

test("a tool row shows how long the call took, from the times of its call and result lines; a row with no timing shows none", async ({
  page,
}) => {
  const transcript = new Transcript()
    .at("2026-11-17T14:03:00.000Z")
    .call("toolu_bash_slow", "Bash", { command: "npm test -- upload" })
    .at("2026-11-17T14:03:12.000Z")
    .result("toolu_bash_slow", "ok", { output: { stdout: "ok", stderr: "", interrupted: false } })
    .call("toolu_bash_untimed", "Bash", { command: "git status" })
    .result("toolu_bash_untimed", "nothing to commit", {
      output: { stdout: "nothing to commit", stderr: "", interrupted: false },
    })
    .done("Done.");
  const id = await implementRun({ transcript: transcript.toString() });
  const panel = await openTry(page, id, "Transcript");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  await expect(tab.getByRole("button", { name: /^Bash\b.*npm test -- upload/ })).toContainText("12s");
  await expect(tab.getByRole("button", { name: /^Bash\b.*git status/ })).not.toContainText(/\d+s$/);
});

test("a tool call that failed is marked as failed, and opens on its error", async ({ page }) => {
  const transcript = new Transcript()
    .call("toolu_bash_ok", "Bash", { command: "git status" })
    .result("toolu_bash_ok", "nothing to commit", {
      output: { stdout: "nothing to commit", stderr: "", interrupted: false },
    })
    .call("toolu_bash_bad", "Bash", { command: "npm run lint" })
    .result("toolu_bash_bad", "Exit code 2\nsrc/upload.ts:3:7 unused variable 'size'", { isError: true })
    .done("Lint fails.");
  const id = await implementRun({ transcript: transcript.toString() });
  const panel = await openTry(page, id, "Transcript");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  const failed = tab.getByRole("button", { name: /^Bash\b.*npm run lint/ });
  const ok = tab.getByRole("button", { name: /^Bash\b.*git status/ });
  await expect(failed).toHaveAccessibleName(/failed/);
  await expect(ok).not.toHaveAccessibleName(/failed/);

  await failed.click();
  await expect(tab.getByRole("region", { name: "Output of npm run lint" })).toContainText("unused variable 'size'");
});

test("the Raw tab shows the stored lines exactly, the ones the Transcript tab skips too", async ({ page }) => {
  const lines = [
    ...new Transcript()
      .call("toolu_bash_1", "Bash", { command: "printenv TOKEN" })
      .result("toolu_bash_1", "[REDACTED]  (two spaces, a tab:\t, unicode: café →)")
      .done("Done.").jsonl,
    "not json: Claude Code printed a warning here",
  ];
  const id = await implementRun({ transcript: lines.join("\n") + "\n" });
  const panel = await openTry(page, id, "Raw");
  await expect(panel.getByRole("tablist", { name: "Try views" }).getByRole("tab")).toHaveText([
    "Summary",
    "Transcript",
    "Raw",
  ]);
  await expect(panel.getByRole("tab", { name: "Raw" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("tab", { name: "Raw" })).toBeFocused();

  const stored = panel
    .getByRole("tabpanel", { name: "Raw" })
    .getByRole("list", { name: "Stored lines" })
    .getByRole("listitem");
  await expect(stored).toHaveCount(lines.length);
  expect(await stored.allTextContents()).toEqual(lines);
});

test("a try with stderr shows it after its transcript", async ({ page }) => {
  const transcript = new Transcript().say("Starting on the upload handler.").done("Stopped.");
  const id = await implementRun({
    transcript: transcript.toString(),
    stderr: "Error: connect ETIMEDOUT 10.0.0.7:443\n    at TLSSocket.onTimeout\n",
  });
  const panel = await openTry(page, id, "Transcript");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  const message = tab.getByText("Starting on the upload handler.");
  const stderr = tab.getByRole("region", { name: "stderr" });
  await expect(stderr).toContainText("Error: connect ETIMEDOUT 10.0.0.7:443");
  const [m, s] = [(await message.boundingBox())!, (await stderr.boundingBox())!];
  expect(s.y, "stderr comes after the transcript").toBeGreaterThanOrEqual(m.y + m.height);
});

for (const [what, transcript] of [
  ["no transcript", undefined],
  ["an empty transcript, as a step stores when Claude Code wrote nothing", ""],
] as const)
  test(`a try with ${what} shows an empty state, and no stderr`, async ({ page }) => {
    const id = await implementRun({ transcript });
    const panel = await openTry(page, id, "Transcript");
    const tab = panel.getByRole("tabpanel", { name: "Transcript" });
    await expect(tab).toContainText("No transcript");
    await expect(tab.getByRole("region", { name: "stderr" })).toHaveCount(0);
    await expect(tab.getByRole("button")).toHaveCount(0);

    await panel.getByRole("tab", { name: "Raw" }).click();
    await expect(panel.getByRole("tabpanel", { name: "Raw" })).toContainText("No transcript");
  });

test("an agent bar shows one tick per tool call, inside the bar, without the page fetching the transcript", async ({
  page,
}) => {
  const id = await implementRun({ transcript: implementTranscript().toString() });
  const fetched: Array<string> = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/transcript")) fetched.push(r.url());
  });
  await page.goto(`/runs/${id}`);
  await signInOnGitHub(page, ALLOWED.login);
  await page.getByRole("list", { name: "Phases" }).getByRole("button", { name: "Implement workers" }).click();

  const bar = page.getByRole("button", { name: /^implementer try 1\b/ });
  const ticks = page.getByRole("list", { name: "implementer try 1 tool calls" }).getByRole("listitem");
  await expect(ticks).toHaveCount(2);
  await expect(ticks.nth(0)).toHaveAccessibleName("Bash: npm test -- upload");
  await expect(ticks.nth(1)).toHaveAccessibleName("Edit: src/upload.ts");
  const b = (await bar.boundingBox())!;
  const xs: Array<number> = [];
  for (const tick of await ticks.all()) {
    const t = (await tick.boundingBox())!;
    expect(t.x, "the tick starts inside the bar").toBeGreaterThanOrEqual(b.x);
    expect(t.x + t.width, "the tick ends inside the bar").toBeLessThanOrEqual(b.x + b.width);
    xs.push(t.x);
  }
  expect(xs[0]!, "ticks follow the order of the calls").toBeLessThan(xs[1]!);

  // The ticks leave the bar clickable.
  await bar.click({ position: { x: xs[0]! - b.x + 1, y: b.height / 2 } });
  const panel = page.getByRole("region", { name: "Try" });
  await expect(panel.getByRole("tabpanel", { name: "Summary" })).toBeVisible();
  // The whole transcript is fetched only for the tab that shows it.
  expect(fetched, "transcripts fetched for the timeline and the Summary tab").toEqual([]);
  await panel.getByRole("tab", { name: "Transcript" }).click();
  await expect(
    panel.getByRole("tabpanel", { name: "Transcript" }).getByRole("button", { name: /^Bash\b/ }),
  ).toBeVisible();
  expect(fetched).toHaveLength(1);
});

/** An implementer that hands a search to an Explore subagent, then reports. */
function delegatingTranscript() {
  const task = "toolu_task_1";
  return new Transcript()
    .say("I will have a subagent find the callers.")
    .call(task, "Task", {
      description: "Find upload callers",
      subagent_type: "Explore",
      prompt: "List every caller of upload().",
    })
    .call("toolu_grep_1", "Grep", { pattern: String.raw`upload\(` }, task)
    .result("toolu_grep_1", "src/api.ts\nsrc/cli.ts", { parent: task })
    .call("toolu_read_1", "Read", { file_path: "/workspace/repo/src/api.ts" }, task)
    .result("toolu_read_1", "     1\timport { upload } from './upload';", { parent: task })
    .result(task, "Two callers: src/api.ts and src/cli.ts.", {
      output: { status: "completed", totalDurationMs: 42_000 },
    })
    .call("toolu_task_2", "Task", {
      description: "Check the tests",
      subagent_type: "Explore",
      prompt: "Which tests cover upload()?",
    })
    .call("toolu_glob_1", "Glob", { pattern: "test/**/upload*.ts" }, "toolu_task_2")
    .result("toolu_glob_1", "test/upload.test.ts", { parent: "toolu_task_2" })
    .result("toolu_task_2", "One: test/upload.test.ts.", { output: { status: "completed", totalDurationMs: 20_000 } })
    .say("Both callers pass the file through.")
    .done("Both callers pass the file through.");
}

test("a subagent appears as a sub-lane under the agent that started it, and as a group under its call in the transcript", async ({
  page,
}) => {
  const id = await implementRun({ transcript: delegatingTranscript().toString() });
  await page.goto(`/runs/${id}`);
  await signInOnGitHub(page, ALLOWED.login);
  const implement = page
    .getByRole("list", { name: "Phases" })
    .getByRole("listitem", { name: "Implement", exact: true });
  await implement.getByRole("button", { name: "Implement workers" }).click();

  // The agent's own bar ticks only its own call; the subagent's calls are the subagent's.
  await expect(page.getByRole("list", { name: "implementer try 1 tool calls" }).getByRole("listitem")).toHaveCount(2);
  // One sub-lane per subagent, each with a tick per call it made.
  const lanes = implement.getByRole("group", { name: /subagent of implementer$/ });
  await expect(lanes).toHaveCount(2);
  await expect(lanes.nth(0)).toHaveAccessibleName("Explore subagent: Find upload callers, subagent of implementer");
  await expect(lanes.nth(1)).toHaveAccessibleName("Explore subagent: Check the tests, subagent of implementer");
  const lane = lanes.nth(0);
  await expect(lane).toContainText("Explore");
  await expect(lane).toContainText("Find upload callers");
  const bar = lane.getByRole("button", { name: /^Explore subagent: Find upload callers, 42s$/ });
  await expect(bar).toBeVisible();
  const subTicks = page
    .getByRole("list", { name: "Explore subagent: Find upload callers tool calls" })
    .getByRole("listitem");
  await expect(subTicks).toHaveCount(2);
  await expect(subTicks.nth(0)).toHaveAccessibleName(String.raw`Grep: upload\(`);
  await expect(subTicks.nth(1)).toHaveAccessibleName("Read: src/api.ts");
  await expect(
    page.getByRole("list", { name: "Explore subagent: Check the tests tool calls" }).getByRole("listitem"),
  ).toHaveCount(1);
  // It sits inside the agent's try.
  const [s, t] = [
    (await bar.boundingBox())!,
    (await page.getByRole("button", { name: /^implementer try 1\b/ }).boundingBox())!,
  ];
  expect(s.x).toBeGreaterThanOrEqual(t.x);
  expect(s.x + s.width).toBeLessThanOrEqual(t.x + t.width + 1);

  // The subagent's bar opens the try that started it, on its transcript.
  await bar.click();
  const panel = page.getByRole("region", { name: "Try" });
  await expect(panel.getByRole("heading", { level: 2 })).toContainText("implementer try 1");
  await panel.getByRole("tab", { name: "Transcript" }).click();
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  // One row at the top level, the Task call; the subagent's calls are under it.
  await expect(tab.getByRole("button", { expanded: false })).toHaveCount(2);
  const call = tab.getByRole("button", { name: /^Task\b.*Find upload callers/ });
  await expect(tab.getByRole("group", { name: "Explore subagent: Find upload callers" })).toHaveCount(0);
  await call.press("Enter");
  await expect(call).toHaveAttribute("aria-expanded", "true");
  const group = tab.getByRole("group", { name: "Explore subagent: Find upload callers" });
  await expect(group.getByRole("button", { name: /^Grep\b/ })).toBeVisible();
  await expect(group.getByRole("button", { name: /^Read\b.*src\/api\.ts/ })).toBeVisible();
  await expect(tab.getByText("Two callers: src/api.ts and src/cli.ts.")).toBeVisible();
});

test("an opened Read or Write row shows the file's content, a MultiEdit row its diff", async ({ page }) => {
  const transcript = new Transcript()
    .call("toolu_read_1", "Read", { file_path: "/workspace/repo/src/api.ts" })
    .result("toolu_read_1", "     1\timport { upload } from './upload';\n     2\texport const routes = [upload];", {
      output: {
        type: "text",
        file: {
          filePath: "/workspace/repo/src/api.ts",
          content: "import { upload } from './upload';\nexport const routes = [upload];",
          numLines: 2,
          startLine: 1,
          totalLines: 2,
        },
      },
    })
    .call("toolu_write_1", "Write", {
      file_path: "/workspace/repo/docs/uploads.md",
      content: "# Uploads\n\nEmpty files are refused.\n",
    })
    .result("toolu_write_1", "File created successfully at: /workspace/repo/docs/uploads.md")
    .call("toolu_multi_1", "MultiEdit", {
      file_path: "/workspace/repo/src/upload.ts",
      edits: [
        { old_string: "store.put(file)", new_string: "store.put(file, { checksum: true })" },
        { old_string: "export function upload", new_string: "export async function upload" },
      ],
    })
    .result("toolu_multi_1", "Applied 2 edits to /workspace/repo/src/upload.ts", {
      output: { filePath: "/workspace/repo/src/upload.ts", originalFile: UPLOAD_OLD },
    })
    .done("Done.");
  const id = await implementRun({ transcript: transcript.toString() });
  const panel = await openTry(page, id, "Transcript");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  await tab.getByRole("button", { name: /^Read\b.*src\/api\.ts/ }).click();
  const read = tab.getByRole("region", { name: "Contents of src/api.ts" });
  await expect(read).toContainText("export const routes = [upload];");
  // The file as it is, not the line numbers Claude Code added for the model.
  await expect(read).not.toContainText("1\timport");

  await tab.getByRole("button", { name: /^Write\b.*docs\/uploads\.md/ }).click();
  await expect(tab.getByRole("region", { name: "Contents of docs/uploads.md" })).toContainText(
    "Empty files are refused.",
  );

  await tab.getByRole("button", { name: /^MultiEdit\b.*src\/upload\.ts/ }).click();
  const diff = tab.getByRole("region", { name: "Changes to src/upload.ts" });
  await expect(diff).toContainText("export async function upload(file: File) {");
  await expect(diff).toContainText("return store.put(file, { checksum: true });");
  await expect(diff).toContainText("2 additions");
  await expect(diff).toContainText("2 deletions");
});

// Markup under `root`, shadow roots included, that could run script: script-bearing elements,
// `on*` handler attributes and `javascript:` URLs.
async function unsafeMarkup(root: Locator): Promise<Array<string>> {
  return root.evaluate((el) => {
    const found: Array<string> = [];
    const visit = (node: Element) => {
      const tag = node.tagName.toLowerCase();
      if (["script", "iframe", "img", "object", "embed"].includes(tag)) found.push(`<${tag}>`);
      for (const a of node.attributes) {
        if (a.name.toLowerCase().startsWith("on")) found.push(`${tag} ${a.name}`);
        if (
          /^\s*javascript:/i.test(a.value) &&
          ["href", "src", "xlink:href", "action", "formaction"].includes(a.name.toLowerCase())
        )
          found.push(`${tag} ${a.name}=${a.value}`);
      }
      for (const child of node.children) visit(child);
      if (node.shadowRoot) for (const child of node.shadowRoot.children) visit(child);
    };
    visit(el);
    return found;
  });
}

test("HTML in a message, a file or a diff shows as text and cannot run script", async ({ page }) => {
  const payload = '<img src="x" onerror="window.__pwned = \'img\'">';
  const transcript = new Transcript()
    .say(
      [
        "Plain <b>words</b>.",
        payload,
        "<iframe src=\"javascript:window.__pwned='iframe'\"></iframe>",
        '<script>window.__pwned = "script"</script>',
        "[open me](javascript:window.__pwned='link')",
        "```html\n<script>window.__pwned = 'fence'</script>\n```",
      ].join("\n\n"),
    )
    .call("toolu_read_html", "Read", { file_path: "/workspace/repo/public/page.html" })
    .result("toolu_read_html", "", {
      output: {
        type: "text",
        file: {
          filePath: "/workspace/repo/public/page.html",
          content: `<script>window.__pwned = 'read'</script>\n${payload}\n`,
        },
      },
    })
    .call("toolu_edit_html", "Edit", {
      file_path: "/workspace/repo/public/page.html",
      old_string: "<p>hi</p>",
      new_string: `<p>hi</p>${payload}<script>window.__pwned = 'diff'</script>`,
    })
    .result("toolu_edit_html", "The file /workspace/repo/public/page.html has been updated.", {
      output: { originalFile: "<p>hi</p>\n" },
    })
    .done("Done.");
  const id = await implementRun({ transcript: transcript.toString() });
  const panel = await openTry(page, id, "Transcript");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });

  await expect(tab.getByText("open me")).toBeVisible();
  expect(await unsafeMarkup(tab), "markup from the message").toEqual([]);
  // The message's HTML is text the operator can read.
  await expect(tab).toContainText("Plain <b>words</b>.");
  await expect(tab).toContainText(payload);
  await expect(tab).toContainText("<iframe src=");
  await expect(tab).toContainText("window.__pwned = 'fence'");
  await expect(tab.getByRole("link", { name: "open me" })).toHaveCount(0);

  // A highlighted file and a diff show the same payload as text.
  await tab.getByRole("button", { name: /^Read\b.*page\.html/ }).click();
  await expect(tab.getByRole("region", { name: "Contents of public/page.html" })).toContainText(payload);
  await tab.getByRole("button", { name: /^Edit\b.*page\.html/ }).click();
  await expect(tab.getByRole("region", { name: "Changes to public/page.html" })).toContainText(payload);

  expect(await unsafeMarkup(tab), "markup from the file and the diff").toEqual([]);
  await tab.getByText("open me").click();
  expect(await page.evaluate(() => (window as { __pwned?: string }).__pwned)).toBeUndefined();
});

test("an Edit whose new text holds $$ and $& shows that text in its diff, as written", async ({ page }) => {
  const transcript = new Transcript()
    .call("toolu_edit_dollar", "Edit", {
      file_path: "/workspace/repo/scripts/pid.sh",
      old_string: "echo start",
      new_string: "echo pid $$ and match $& and $' end",
    })
    .result("toolu_edit_dollar", "The file /workspace/repo/scripts/pid.sh has been updated.", {
      output: { filePath: "/workspace/repo/scripts/pid.sh", originalFile: "#!/bin/sh\necho start\n" },
    })
    .done("Done.");
  const id = await implementRun({ transcript: transcript.toString() });
  const panel = await openTry(page, id, "Transcript");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });
  await tab.getByRole("button", { name: /^Edit\b.*scripts\/pid\.sh/ }).click();
  const diff = tab.getByRole("region", { name: "Changes to scripts/pid.sh" });
  await expect(diff).toContainText("echo pid $$ and match $& and $' end");
  await expect(diff).toContainText("1 addition");
  await expect(diff).toContainText("1 deletion");
});

test("text, a tool call and more text in one assistant turn show in that order", async ({ page }) => {
  const transcript = new Transcript()
    .assistant([
      { type: "text", text: "First I look at the tree." },
      { type: "tool_use", id: "toolu_ls", name: "Bash", input: { command: "ls src" } },
      { type: "text", text: "Then I decide what to change." },
    ])
    .result("toolu_ls", "upload.ts")
    .done("Done.");
  const id = await implementRun({ transcript: transcript.toString() });
  const panel = await openTry(page, id, "Transcript");
  const tab = panel.getByRole("tabpanel", { name: "Transcript" });
  const boxes = await Promise.all(
    [
      tab.getByText("First I look at the tree."),
      tab.getByRole("button", { name: /^Bash\b.*ls src/ }),
      tab.getByText("Then I decide what to change."),
    ].map(async (l) => (await l.boundingBox())!),
  );
  expect(boxes[1]!.y, "the call comes after the first text").toBeGreaterThan(boxes[0]!.y);
  expect(boxes[2]!.y, "the second text comes after the call").toBeGreaterThan(boxes[1]!.y);
});
