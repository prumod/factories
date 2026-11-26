/**
 * The blueprint's own traversal and routing (src/blueprint.ts), which config.ts and validate.ts share: the stage tree in
 * declaration order, the terminal outcomes, and the route an approved approval request of each kind takes. Each rule is
 * checked against the test definition loaded from disk.
 */
import { describe, expect, test } from "vitest";

import { approvedRoute, isTerminalOutcome, stageNodes } from "../src/blueprint.js";
import { load } from "../src/config.js";
import { copyDefinition } from "./helpers.js";

describe("stage tree", () => {
  test("a flat list is one leaf per stage, in declaration order, with no parent", () => {
    const raw = [{ id: "triage" }, { id: "implement" }];
    expect(stageNodes(raw)).toEqual([
      { id: "triage", leafId: "triage", parent: null, group: false, raw: raw[0] },
      { id: "implement", leafId: "implement", parent: null, group: false, raw: raw[1] },
    ]);
  });

  test("a group is listed before its children, and each child is addressed by its dot path", () => {
    const raw = [{ id: "work", stages: [{ id: "implement" }, { id: "verify" }] }];
    expect(stageNodes(raw).map((n) => [n.id, n.leafId, n.parent, n.group])).toEqual([
      ["work", "work", null, true],
      ["work.implement", "implement", "work", false],
      ["work.verify", "verify", "work", false],
    ]);
  });

  test("a group nested in a group keeps the whole path as its dot path", () => {
    const raw = [{ id: "a", stages: [{ id: "b", stages: [{ id: "c" }] }] }];
    expect(stageNodes(raw).map((n) => [n.id, n.parent])).toEqual([
      ["a", null],
      ["a.b", "a"],
      ["a.b.c", "a.b"],
    ]);
  });

  test("a repeated ID is listed each time it is declared, so the validator can name it", () => {
    expect(stageNodes([{ id: "a" }, { id: "a" }]).map((n) => n.id)).toEqual(["a", "a"]);
  });

  test("each node carries the declaration it came from, unchanged", () => {
    const leaf = { id: "verify", worker: "reviewer" };
    const [node] = stageNodes([leaf]);
    expect(node!.raw).toBe(leaf);
  });
});

describe("terminal outcomes", () => {
  test("done, escalated and rejected end a run; any other ID does not", () => {
    expect(["done", "escalated", "rejected"].map(isTerminalOutcome)).toEqual([true, true, true]);
    expect(["work", "triage", "DONE", ""].map(isTerminalOutcome)).toEqual([false, false, false, false]);
  });
});

describe("per-kind approval routing", () => {
  const bp = load(copyDefinition()).blueprint!;

  test("an approved request of a kind leads where the blueprint's approvals map says", () => {
    expect(approvedRoute(bp, { content: { approve: "implement" } }, "content")).toEqual({ kind: "stage", id: "implement" });
  });

  test("an approved request may end the run at a terminal outcome", () => {
    expect(approvedRoute(bp, { "stage move": { approve: "done" } }, "stage move")).toEqual({ kind: "terminal", outcome: "done" });
  });

  test("a kind the approvals map names no route for leads nowhere", () => {
    expect(approvedRoute(bp, { content: { approve: "implement" } }, "tool use")).toBeNull();
    expect(approvedRoute(bp, {}, "content")).toBeNull();
    expect(approvedRoute(bp, { content: {} }, "content")).toBeNull();
  });

  test("a kind the blueprint does not know is refused", () => {
    expect(() => approvedRoute(bp, { content: { approve: "implement" } }, "bogus kind")).toThrow(/bogus kind/);
  });

  test("a target that is no declared stage or terminal outcome is refused, never followed", () => {
    expect(() => approvedRoute(bp, { content: { approve: "nowhere" } }, "content")).toThrow(/nowhere/);
    expect(() => approvedRoute(bp, { content: { approve: "work" } }, "content")).toThrow(/work/);
  });
});
