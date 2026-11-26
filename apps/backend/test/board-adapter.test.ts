import { readFileSync } from "node:fs";
import { join } from "node:path";
import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, test } from "vitest";

import { BoardIntake, BoardNotifier, BoardThreadSync, isBoardRef } from "../src/adapters/board.js";
import { CompositeIntake } from "../src/adapters/intake.js";
import type { IntakeAdapter, Ticket } from "../src/adapters/intake.js";
import { CompositeNotifier } from "../src/adapters/notify.js";
import type { Notifier } from "../src/adapters/notify.js";
import type { Run } from "../src/db.js";

const ticketSchema = JSON.parse(readFileSync(join(import.meta.dirname, "../schemas/ticket.schema.json"), "utf8"));
const ajv = new Ajv2020();
(addFormats as unknown as (a: Ajv2020) => void)(ajv);
const validateTicket = ajv.compile(ticketSchema);

function makeMemoryBoard() {
  const backend = local({ memory: true });
  const handle = board({ backend });
  return { backend, handle };
}

function fakeRun(overrides: Partial<Run> = {}): Run {
  const now = new Date("2026-01-01T00:00:00Z");
  return {
    id: "run-20260101-abcdef",
    factory: "test-factory",
    issue_ref: "prumod/factory-test#1",
    factory_version: "sha256:0000",
    automation: "issue-assigned",
    state: "NEEDS_INFO",
    state_seq: 2,
    state_entered_at: now,
    arrival_at: now,
    waiting_since: now,
    resume_state: null,
    fix_attempts: 0,
    ticket: { title: "Fix login", url: "https://github.com/prumod/factory-test/issues/1", comments: [] },
    plan: null,
    verdict: null,
    verdict_history: null,
    feedback: null,
    branch: null,
    head_sha: null,
    pr: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe("Vercel Board adapters", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  test("BoardIntake polls matching threads, validates ticket.schema.json, and posts idempotent comments", async () => {
    const { backend, handle } = makeMemoryBoard();
    cleanups.push(() => backend.close());

    const openMsg = await handle.post("factory/intake", {
      text: "# Add dark mode\n\nPlease support dark mode in settings.",
      labels: { factory: "factory:Test" },
    });
    await handle.post("factory/intake", {
      text: "Closed item",
      labels: { factory: "factory:Test", status: "closed" },
    });
    await handle.post("factory/intake", {
      text: "Unrelated item",
      labels: { other: "1" },
    });

    const intake = new BoardIntake({
      board: handle,
      repo: "prumod/factory-test",
      channel: "factory/intake",
      triggers: [["issue-assigned", ["factory:Test"]]],
    });

    const polled = await intake.poll();
    expect(polled).toHaveLength(1);
    const [automation, ticket] = polled[0]!;
    expect(automation).toBe("issue-assigned");
    expect(ticket.source).toBe("board");
    expect(ticket.ref).toBe(`board:${openMsg.id}`);
    expect(ticket.title).toBe("Add dark mode");
    expect(ticket.body).toBe("Please support dark mode in settings.");
    expect(validateTicket(ticket)).toBe(true);

    const url1 = await intake.comment(ticket.ref, "triage:run-1", "Working on this.");
    const url2 = await intake.comment(ticket.ref, "triage:run-1", "Working on this.");
    expect(url1).toBe(url2);

    await handle.reply(openMsg.id, "Yes, use CSS variables.");
    const fetched = await intake.get(ticket.ref);
    expect(fetched.comments).toHaveLength(2);
    expect(fetched.comments[0]!.from_factory).toBe(true);
    expect(fetched.comments[1]!.from_factory).toBe(false);
    expect(fetched.comments[1]!.body).toBe("Yes, use CSS variables.");
    expect(validateTicket(fetched)).toBe(true);
  });

  test("BoardNotifier routes ESCALATED to escalationChannel", async () => {
    const { backend, handle } = makeMemoryBoard();
    cleanups.push(() => backend.close());

    const notifier = new BoardNotifier({
      board: handle,
      channel: "factory/notifications",
      escalationChannel: "factory/escalations",
    });

    await notifier.notify("PR_OPENED", "run-1", "o/r#1", "https://example.test/1", "PR is ready");
    await notifier.notify("ESCALATED", "run-2", "o/r#2", "https://example.test/2", "Stuck after 3 attempts");

    const notes = await handle.threads({ channel: "factory/notifications" });
    const escs = await handle.threads({ channel: "factory/escalations" });
    expect(notes.threads).toHaveLength(1);
    expect(notes.threads[0]!.message.text).toContain("run-1");
    expect(escs.threads).toHaveLength(1);
    expect(escs.threads[0]!.message.text).toContain("run-2");
  });

  test("BoardThreadSync mirrors state changes, operator actions, and polls human replies", async () => {
    const { backend, handle } = makeMemoryBoard();
    cleanups.push(() => backend.close());

    const sync = new BoardThreadSync({ board: handle, channel: "factory/runs" });
    const run = fakeRun({ waiting_since: new Date(Date.now() - 60_000) });

    await sync.onStateChange(run, "NEEDS_INFO", "Which OAuth scopes do we need?");
    await sync.onStateChange(run, "NEEDS_INFO", "Which OAuth scopes do we need?");
    await sync.onOperatorAction(run, "answer", "read:user only");

    const page = await handle.threads({ channel: "factory/runs", label: { run: run.id } });
    expect(page.threads).toHaveLength(1);
    const threadId = page.threads[0]!.message.id;
    const view = await handle.thread(threadId);
    // 1 state change (deduped) + 1 operator action = 2 factory replies
    expect(view.replies).toHaveLength(2);

    // Human replies on the Board thread
    await handle.reply(threadId, "Also include user:email");
    const humanReplies = await sync.pollReplies(run);
    expect(humanReplies).toHaveLength(1);
    expect(humanReplies[0]!.body).toBe("Also include user:email");
  });

  test("CompositeIntake and CompositeNotifier route and fan out across adapters", async () => {
    const { backend, handle } = makeMemoryBoard();
    cleanups.push(() => backend.close());

    const boardIntake = new BoardIntake({
      board: handle,
      repo: "prumod/factory-test",
      channel: "factory/intake",
      triggers: [["issue-assigned", []]],
    });
    const post = await handle.post("factory/intake", "Board task");

    const ghCalls: Array<string> = [];
    const fakeGh: IntakeAdapter = {
      poll: async () => [],
      get: async (ref) => {
        ghCalls.push(`get:${ref}`);
        return {
          source: "github",
          ref,
          repo: "prumod/factory-test",
          number: 9,
          title: "GH",
          body: "",
          url: "https://github.com/prumod/factory-test/issues/9",
          author: "alice",
          labels: [],
          state: "open",
          created_at: "2026-01-01T00:00:00Z",
          comments: [],
        } satisfies Ticket;
      },
      comment: async (ref, key) => {
        ghCalls.push(`comment:${ref}:${key}`);
        return "https://github.com/comment";
      },
    };

    const composite = new CompositeIntake([
      { matches: isBoardRef, adapter: boardIntake },
      { matches: () => true, adapter: fakeGh },
    ]);

    const polled = await composite.poll();
    expect(polled).toHaveLength(1);
    expect(polled[0]![1].ref).toBe(`board:${post.id}`);

    await composite.get("prumod/factory-test#9");
    expect(ghCalls).toEqual(["get:prumod/factory-test#9"]);

    const seen: Array<string> = [];
    const n1: Notifier = { notify: async (_e, id) => void seen.push(`n1:${id}`) };
    const n2: Notifier = { notify: async (_e, id) => void seen.push(`n2:${id}`) };
    await new CompositeNotifier([n1, n2]).notify("ESCALATED", "run-9", "o/r#1", "https://u", "msg");
    expect(seen).toEqual(["n1:run-9", "n2:run-9"]);
  });
});
