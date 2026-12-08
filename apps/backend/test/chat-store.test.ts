/**
 * The chat's two stores on a real Postgres: the history behind assistant-ui's ThreadHistoryAdapter
 * and the SessionBindingStore behind ClaudeAgentAdapter's sessionRecovery. A "restart" is a second
 * PgDb on the same database. Set FACTORY_TEST_DATABASE_URL (test/with-postgres.sh starts a
 * throwaway server); without it every test here is skipped.
 */
import { randomBytes } from "node:crypto";
import type { SessionBinding } from "@ag-ui/claude-agent-sdk";
import pg from "pg";
import { afterAll, afterEach, describe, expect, test } from "vitest";

import type { ChatHistoryItem } from "@factory/api";
import { chatHistory, keepActionResults, sessionBindings } from "../src/chat-store.js";
import { PgDb } from "../src/db.js";

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
if (!ADMIN_URL) {
  console.warn(
    "chat-store.test.ts: FACTORY_TEST_DATABASE_URL is not set; the Postgres tests are skipped (run test/with-postgres.sh).",
  );
}
const dbTest = ADMIN_URL ? test : test.skip;

const opened: Array<PgDb> = [];
const created: Array<string> = [];

/** A fresh, migrated database; `connect()` opens another PgDb on it, the way a restarted backend does. */
async function freshDatabase(): Promise<{ connect: () => PgDb }> {
  const name = `factory_t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  created.push(name);
  const u = new URL(ADMIN_URL!);
  u.pathname = `/${name}`;
  const connect = () => {
    const db = new PgDb({ connectionString: u.toString() });
    opened.push(db);
    return db;
  };
  await connect().migrate();
  return { connect };
}

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

afterAll(async () => {
  if (!ADMIN_URL || created.length === 0) return;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});

const SECRET = "ghs_secret-token-value";
/** Redacts SECRET, the way the factory's Redactor redacts a token from the environment. */
const redactor = { text: (s: string) => s.replaceAll(SECRET, "[REDACTED]") };

const userMessage = (id: string, text: string): ChatHistoryItem["message"] => ({
  id,
  role: "user",
  createdAt: "2026-11-20T10:00:00.000Z",
  content: [{ type: "text", text }],
  attachments: [],
  metadata: { custom: {} },
});

describe("session bindings (the paused approval survives a restart)", () => {
  const binding: SessionBinding = {
    sessionId: "sess-1",
    profile: "default",
    pending: { id: "toolu_1", name: "retry_run", input: { run: "r-1", note: "again" } },
    frontendTools: [{ name: "retry_run", description: "Retry a run", parameters: { type: "object" } }],
  };

  dbTest("a binding saved before a restart is loaded after it, intact", async () => {
    const { connect } = await freshDatabase();
    await sessionBindings(connect(), redactor).save("thread-1", binding);

    const restarted = sessionBindings(connect(), redactor);
    expect(await restarted.load("thread-1")).toEqual(binding);
  });

  dbTest("load returns undefined for a thread with no binding", async () => {
    const { connect } = await freshDatabase();
    expect(await sessionBindings(connect(), redactor).load("nobody")).toBeUndefined();
  });

  dbTest("save replaces the thread's binding, and bindings of other threads stay apart", async () => {
    const { connect } = await freshDatabase();
    const store = sessionBindings(connect(), redactor);
    await store.save("thread-1", binding);
    await store.save("thread-2", { sessionId: "sess-2", profile: "default" });
    const resolved: SessionBinding = { sessionId: "sess-1", profile: "default" };
    await store.save("thread-1", resolved);

    const restarted = sessionBindings(connect(), redactor);
    expect(await restarted.load("thread-1")).toEqual(resolved);
    expect(await restarted.load("thread-2")).toEqual({ sessionId: "sess-2", profile: "default" });
  });

  dbTest("delete forgets the thread's binding and leaves the other threads' bindings alone", async () => {
    const { connect } = await freshDatabase();
    const store = sessionBindings(connect(), redactor);
    await store.save("thread-1", binding);
    await store.save("thread-2", { sessionId: "sess-2", profile: "default" });
    await store.delete("thread-1");

    const restarted = sessionBindings(connect(), redactor);
    expect(await restarted.load("thread-1")).toBeUndefined();
    expect(await restarted.load("thread-2")).toEqual({ sessionId: "sess-2", profile: "default" });
  });
});

describe("an action call's stored result (a card decides once)", () => {
  const DONE = { status: "done", run: { id: "r-1", state: "IMPLEMENT", issue: 7, page: "/runs/r-1" } };
  const DECLINED = { status: "declined" };
  const CANCELLED = { error: "Tool call cancelled by user" };
  const reply = (
    result?: unknown,
    status: Record<string, unknown> = { type: "requires-action", reason: "tool-calls" },
    extra: Record<string, unknown> = {},
  ): ChatHistoryItem => ({
    parentId: "u1",
    message: {
      id: "m1",
      role: "assistant",
      createdAt: "2026-11-20T10:00:00.000Z",
      status,
      content: [
        {
          type: "tool-call",
          toolCallId: "t1",
          toolName: "approve_run",
          args: { run_id: "r-1" },
          ...(result === undefined ? {} : { result }),
          ...extra,
        },
      ],
    },
  });
  const storedCall = async (store: ReturnType<typeof chatHistory>) => {
    const { messages } = await store.load("thread-1");
    return (messages[0]!.message.content as Array<Record<string, unknown>>)[0]!;
  };

  dbTest("a stale tab's cancel does not replace the factory's outcome, and its sender is told", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    expect(await store.append("thread-1", reply(DONE, { type: "complete", reason: "unknown" }))).toBe(true);

    expect(
      await store.append("thread-1", reply(CANCELLED, { type: "complete", reason: "unknown" }, { isError: true })),
    ).toBe(false);

    const call = await storedCall(store);
    expect(call.result).toEqual(DONE);
    expect(call.isError).toBeUndefined();
  });

  dbTest("a save without the result keeps it, and the reply stays decided", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    await store.append("thread-1", reply(DONE, { type: "complete", reason: "unknown" }));

    expect(await store.append("thread-1", reply())).toBe(true);

    expect((await storedCall(store)).result).toEqual(DONE);
    expect((await store.load("thread-1")).messages[0]!.message.status).toEqual({ type: "complete", reason: "unknown" });
  });

  dbTest("the factory's done replaces a stored Reject or cancel, and nothing replaces a done", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    await store.append("thread-1", reply(DECLINED));
    expect(await store.append("thread-1", reply(DONE))).toBe(true);
    expect((await storedCall(store)).result).toEqual(DONE);

    expect(await store.append("thread-1", reply(DECLINED))).toBe(false);
    expect((await storedCall(store)).result).toEqual(DONE);
  });

  dbTest("the same result as JSON text is not a different one", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    await store.append("thread-1", reply(DONE));
    expect(await store.append("thread-1", reply(JSON.stringify(DONE)))).toBe(true);
  });

  /** The reply that resumes after a decision: a new message holding the same call, as the runtime stores it. */
  const resumed = (id: string, result: unknown, text: string): ChatHistoryItem => {
    const { message, parentId } = reply(result, { type: "complete", reason: "unknown" });
    return {
      parentId,
      message: { ...message, id, content: [...(message.content as Array<unknown>), { type: "text", text }] },
    };
  };

  dbTest("a stale tab's resumed reply, under a new id, is not stored over the factory's outcome", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    await store.append("thread-1", reply(DONE, { type: "complete", reason: "unknown" }));
    await store.append("thread-1", resumed("m2", DONE, "Approved."));

    expect(await store.append("thread-1", resumed("m3", DECLINED, "I left the run as it is."))).toBe(false);

    const { headId, messages } = await store.load("thread-1");
    expect(headId).toBe("m2");
    expect(messages.map((m) => m.message.id)).toEqual(["m1", "m2"]);
  });

  dbTest("the factory's done corrects every stored copy of the call", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    await store.append("thread-1", reply(DECLINED, { type: "complete", reason: "unknown" }));
    await store.append("thread-1", resumed("m2", DECLINED, "I left the run as it is."));

    expect(await store.append("thread-1", reply(DONE, { type: "complete", reason: "unknown" }))).toBe(true);

    const { messages } = await store.load("thread-1");
    for (const { message } of messages)
      expect((message.content as Array<Record<string, unknown>>)[0]!.result).toEqual(DONE);
  });

  dbTest("a refused save still stores the done it brings for another call", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    const twoCalls = (id: string, first: unknown, second: unknown): ChatHistoryItem => ({
      parentId: "u1",
      message: {
        id,
        role: "assistant",
        createdAt: "2026-11-20T10:00:00.000Z",
        status: { type: "complete", reason: "unknown" },
        content: ["t1", "t2"].map((toolCallId, i) => ({
          type: "tool-call",
          toolCallId,
          toolName: "approve_run",
          args: {},
          result: [first, second][i],
        })),
      },
    });
    await store.append("thread-1", twoCalls("m1", DECLINED, DONE));

    // The save carries the factory's done for t1 and a stale Reject for t2, which is refused: the message is not stored.
    expect(await store.append("thread-1", twoCalls("m2", DONE, DECLINED))).toBe(false);

    const { messages } = await store.load("thread-1");
    expect(messages.map((m) => m.message.id)).toEqual(["m1"]);
    expect((messages[0]!.message.content as Array<Record<string, unknown>>).map((c) => c.result)).toEqual([DONE, DONE]);
  });

  dbTest("two saves at once cannot both win: the done stays", async () => {
    const { connect } = await freshDatabase();
    const store = chatHistory(connect(), redactor);
    await Promise.all([
      store.append("thread-1", reply(DONE)),
      store.append("thread-1", reply(DECLINED)),
      store.append("thread-1", reply(CANCELLED)),
    ]);
    expect((await storedCall(store)).result).toEqual(DONE);
  });

  dbTest("a save that starts during another save's transaction waits, and reads what that save stored", async () => {
    const { connect } = await freshDatabase();
    const db = connect();
    const store = chatHistory(db, redactor);
    // The other save, stopped before its commit, holding the thread's lock as appendChatMessage does.
    const other = await db.pool.connect();
    await other.query("BEGIN");
    await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["chat:thread-1"]);
    const { parentId, message } = reply(DONE);
    await other.query("INSERT INTO chat_messages (thread_id, message_id, parent_id, message) VALUES ($1, $2, $3, $4)", [
      "thread-1",
      message.id,
      parentId,
      JSON.stringify(message),
    ]);

    // With the lock it waits before it reads. Without it, it reads no row, waits on the insert, then overwrites the done.
    const declined = store.append("thread-1", reply(DECLINED));
    await expect
      .poll(
        async () =>
          (
            await db.q<{ n: number }>(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
          )[0]!.n,
      )
      .toBe(1);
    await other.query("COMMIT");
    other.release();

    expect(await declined).toBe(false);
    expect((await storedCall(store)).result).toEqual(DONE);
  });
});

describe("keepActionResults (each call's outcome only moves up: pending, a non-done result, done)", () => {
  const DONE = { status: "done" };
  const DECLINED = { status: "declined" };
  const call = (toolCallId: string, result?: unknown) => ({
    type: "tool-call",
    toolCallId,
    toolName: "approve_run",
    args: {},
    ...(result === undefined ? {} : { result }),
  });
  const message = (id: string, ...calls: Array<Record<string, unknown>>) =>
    ({ id, role: "assistant", content: calls }) as unknown as Parameters<typeof keepActionResults>[1];
  const resultsOf = (m: Parameters<typeof keepActionResults>[1]) =>
    (m.content as Array<Record<string, unknown>>).map((c) => c.result);

  test("a refused call does not drop the done that another call of the same save outranks", () => {
    // t1 was declined in m1 and the factory's done arrives with m2; t2 is done in m1 and m2 carries a stale decline.
    const stored = [message("m1", call("t1", DECLINED), call("t2", DONE))];

    const merge = keepActionResults(stored, message("m2", call("t1", DONE), call("t2", DECLINED)));

    expect(merge.refused).toBe(true);
    expect(merge.message).toBeNull();
    expect(merge.rewrite.map((m) => [m.id, resultsOf(m)])).toEqual([["m1", [DONE, DONE]]]);
  });
});

describe("redaction (nothing stored holds a token)", () => {
  dbTest("a token in a message, a tool call's args or result, or the run config is stored redacted", async () => {
    const { connect } = await freshDatabase();
    await chatHistory(connect(), redactor).append("thread-1", {
      parentId: null,
      message: {
        id: "m1",
        role: "assistant",
        createdAt: "2026-11-20T10:00:00.000Z",
        content: [
          { type: "text", text: `token ${SECRET}` },
          {
            type: "tool-call",
            toolCallId: "t1",
            toolName: "run_details",
            args: { q: SECRET },
            result: { log: `x ${SECRET} y` },
          },
        ],
      },
      runConfig: { custom: { note: SECRET } },
    });

    const stored = JSON.stringify(await chatHistory(connect(), redactor).load("thread-1"));
    expect(stored).not.toContain(SECRET);
    expect(stored).toContain("token [REDACTED]");
    expect(stored).toContain("x [REDACTED] y");
  });

  dbTest("a token in a pending approval's input is stored redacted", async () => {
    const { connect } = await freshDatabase();
    await sessionBindings(connect(), redactor).save("thread-1", {
      sessionId: "sess-1",
      profile: "default",
      pending: { id: "toolu_1", name: "answer_run", input: { run: "r-1", answer: `use ${SECRET}` } },
    });

    const loaded = await sessionBindings(connect(), redactor).load("thread-1");
    expect(loaded?.pending?.input).toEqual({ run: "r-1", answer: "use [REDACTED]" });
  });
});

describe("chat history", () => {
  dbTest("messages appended before a restart load in order after it, as stored", async () => {
    const { connect } = await freshDatabase();
    const history = chatHistory(connect(), redactor);
    const first: ChatHistoryItem = { parentId: null, message: userMessage("m1", "what needs me?") };
    const second: ChatHistoryItem = {
      parentId: "m1",
      message: {
        id: "m2",
        role: "assistant",
        createdAt: "2026-11-20T10:00:05.000Z",
        content: [
          { type: "tool-call", toolCallId: "t1", toolName: "list_runs", args: { state: "NEEDS_INFO" }, result: [] },
          { type: "text", text: "Nothing waits on you." },
        ],
        status: { type: "complete", reason: "stop" },
        metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} },
      },
      runConfig: { custom: { source: "chat" } },
    };
    await history.append("thread-1", first);
    await history.append("thread-1", second);

    const loaded = await chatHistory(connect(), redactor).load("thread-1");
    expect(loaded).toEqual({ headId: "m2", messages: [first, second] });
  });

  dbTest("a thread with no messages loads empty, and threads stay apart", async () => {
    const { connect } = await freshDatabase();
    const history = chatHistory(connect(), redactor);
    await history.append("thread-1", { parentId: null, message: userMessage("m1", "hi") });

    expect(await history.load("thread-2")).toEqual({ headId: null, messages: [] });
    expect((await history.load("thread-1")).messages).toHaveLength(1);
  });

  dbTest("appending a message id twice keeps one copy, with the newer content, at its first position", async () => {
    const { connect } = await freshDatabase();
    const history = chatHistory(connect(), redactor);
    await history.append("thread-1", { parentId: null, message: userMessage("m1", "draft") });
    await history.append("thread-1", { parentId: "m1", message: userMessage("m2", "next") });
    await history.append("thread-1", { parentId: null, message: userMessage("m1", "final") });

    const { messages } = await chatHistory(connect(), redactor).load("thread-1");
    expect(messages.map((m) => m.message.id)).toEqual(["m1", "m2"]);
    expect(messages[0]!.message.content).toEqual([{ type: "text", text: "final" }]);
  });
});
