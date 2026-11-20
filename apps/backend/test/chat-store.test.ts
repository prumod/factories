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
import { chatHistory, sessionBindings } from "../src/chat-store.js";
import { PgDb } from "../src/db.js";

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
if (!ADMIN_URL) {
  console.warn("chat-store.test.ts: FACTORY_TEST_DATABASE_URL is not set; the Postgres tests are skipped (run test/with-postgres.sh).");
}
const dbTest = ADMIN_URL ? test : test.skip;

const opened: PgDb[] = [];
const created: string[] = [];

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
          { type: "tool-call", toolCallId: "t1", toolName: "run_details", args: { q: SECRET }, result: { log: `x ${SECRET} y` } },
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
