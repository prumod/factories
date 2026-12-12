import { expect } from "vitest";

import { usePostgres } from "./step-harness.js";

const { dbTest, freshDb } = usePostgres("drop-dashboard-chat.test.ts");

dbTest("startup drops the retired chat tables, including existing history", async () => {
  const { db } = await freshDb();
  await db.q(`
    CREATE TABLE IF NOT EXISTS chat_messages (thread_id text, message_id text, message jsonb);
    CREATE TABLE IF NOT EXISTS chat_session_bindings (thread_id text, binding jsonb);
    INSERT INTO chat_messages (thread_id, message_id, message) VALUES ('old-thread', 'message', '{}');
    INSERT INTO chat_session_bindings (thread_id, binding) VALUES ('old-thread', '{}');
  `);

  await db.migrate();
  await db.migrate();

  const tables = await db.one(`
    SELECT to_regclass('chat_messages') AS messages,
           to_regclass('chat_session_bindings') AS bindings,
           to_regclass('run_threads') AS run_threads,
           to_regclass('foreman_follow_ups') AS follow_ups
  `);
  expect(tables).toEqual({
    messages: null,
    bindings: null,
    run_threads: "run_threads",
    follow_ups: "foreman_follow_ups",
  });
});
