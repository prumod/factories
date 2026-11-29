import { describe, expect, test } from "vitest";

import type { Run, RunState } from "../src/db.js";
import type { EventRow } from "../src/events.js";
import { runMilestones } from "../src/run-views.js";

const at = (iso: string) => new Date(iso);
const move = (state: string, time: string, reason: string | null = null): RunState => ({
  state,
  at: at(time),
  reason,
  attempt: null,
});
const run = (pr: Run["pr"] = null) =>
  ({
    id: "r1",
    factory: "f",
    issue_ref: "o/r#1",
    ticket: { repo: "o/r", number: 1, title: "t", url: "u" },
    state: "OPEN_PR",
    pr,
    fix_attempts: 0,
    created_at: at("2026-03-04T09:00:00Z"),
    updated_at: at("2026-03-04T09:00:00Z"),
    state_entered_at: at("2026-03-04T09:00:00Z"),
  }) as unknown as Run;
const states = (m: Array<RunState>, pr: Run["pr"] = null, events: Array<EventRow> = []) =>
  runMilestones(run(pr), m, events, (s) => s);

describe("runMilestones", () => {
  test("state moves keep their recorded order when the clock stepped back", () => {
    const out = states([
      move("RECEIVED", "2026-03-04T09:00:00Z"),
      move("triage", "2026-03-04T09:10:00Z"),
      move("plan", "2026-03-04T09:05:00Z"),
      move("implement", "2026-03-04T09:20:00Z"),
    ]);
    expect(out.map((m) => (m.kind === "state" ? `${m.from}>${m.to}` : m.kind))).toEqual([
      "null>RECEIVED",
      "RECEIVED>triage",
      "triage>plan",
      "plan>implement",
    ]);
  });

  test("a same-state fix attempt stays a separate milestone with its reason", () => {
    const out = states([
      move("implement", "2026-03-04T09:01:00Z", "plan ready"),
      move("implement", "2026-03-04T09:02:00Z", "fix attempt 1: tests failed"),
    ]);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({
      kind: "state",
      from: "implement",
      to: "implement",
      reason: "fix attempt 1: tests failed",
    });
  });

  test("the PR opening follows the move into OPEN_PR, even when the clock stepped back", () => {
    const out = states(
      [
        move("implement", "2026-03-04T09:10:00Z"),
        move("OPEN_PR", "2026-03-04T09:05:00Z"),
        move("DONE", "2026-03-04T09:06:00Z"),
      ],
      { url: "https://github.com/o/r/pull/9", number: 9 },
      [],
    );
    expect(out.map((m) => (m.kind === "state" ? m.to : m.kind))).toEqual([
      "implement",
      "OPEN_PR",
      "pull_request",
      "DONE",
    ]);
  });
});
