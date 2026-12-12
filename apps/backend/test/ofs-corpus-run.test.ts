/**
 * The spec conformance corpus (ticket #340), at the engine: every corpus definition that loads (`corpus/outcomes.ts`)
 * starts a run from its own automation and walks its Blueprint to `end`, and our own fixture with nested Scopes and
 * Gates runs from start to `end`. The real engine, step handlers, Postgres and a git remote on disk; GitHub,
 * OpenSandbox and Claude Code are fakes. Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";

import { DOC_OUTCOMES, WARP_OUTCOMES } from "./corpus/outcomes.js";
import { docTree } from "./corpus/doc-trees.js";
import {
  corpusWorld,
  engineFor,
  historyOf,
  lastReason,
  runToEnd,
  transitionContext,
  untilState,
} from "./corpus/run-harness.js";
import { warpTree } from "./corpus/warp-trees.js";
import { usePostgres } from "./step-harness.js";
import type { Dict } from "./step-harness.js";

vi.setConfig({ testTimeout: 30_000 });

const { dbTest, freshDb } = usePostgres("ofs-corpus-run.test.ts");

const OUR_FIXTURE = fileURLToPath(new URL("./corpus/our-fixture", import.meta.url));

/** What a run of a definition does. A run that reaches `end` is delivered only when a `verify` Worker's verdict passes. */
interface Walk {
  tree: () => string;
  /** The Stage each Transition the Foreman picks goes to, in order. */
  choices: ReadonlyArray<string>;
  /** The states of the run, from the issue to its last state. */
  history: ReadonlyArray<string>;
  final: "DONE" | "ESCALATED";
}

/** No verify-role Worker passes on the head commit, so the delivery guardrail stops these runs at their `end`. */
const NO_VERIFIER = "no verify-role Stage passed on the head commit";

const DELIVERED: ReadonlyArray<string> = ["RECEIVED", "implement", "verify", "OPEN_PR", "DONE"];
const delivered = (name: string): Walk => ({
  tree: () => docTree(name),
  choices: [],
  history: DELIVERED,
  final: "DONE",
});

/** The Blueprints the spec's documentation shows: triage, then straight to implementation, then the hand-off. */
const blueprintWalk = (name: string): Walk => ({
  tree: () => docTree(name),
  choices: ["implement"],
  history: ["RECEIVED", "triage", "implement", "handoff", "ESCALATED"],
  final: "ESCALATED",
});

const WALKS: Readonly<Record<string, Walk>> = {
  "warp: monorepo-product": {
    tree: () => warpTree("monorepo-product"),
    choices: ["implement", "review", "handoff"],
    history: ["RECEIVED", "scope", "implement", "review", "handoff", "ESCALATED"],
    final: "ESCALATED",
  },
  "warp: related-services": {
    tree: () => warpTree("related-services"),
    choices: ["implement", "review", "correct"],
    history: ["RECEIVED", "scope", "implement", "review", "correct", "handoff", "ESCALATED"],
    final: "ESCALATED",
  },
  "doc: automation": delivered("automation"),
  "doc: benchmark": delivered("benchmark"),
  "doc: blueprint": blueprintWalk("blueprint"),
  "doc: readme-blueprint": blueprintWalk("readme-blueprint"),
  "doc: runner": delivered("runner"),
  "doc: scorer": delivered("scorer"),
  "doc: skill": delivered("skill"),
  "doc: webhook": delivered("webhook"),
  "doc: worker": delivered("worker"),
};

const loading = (outcomes: Record<string, unknown>, prefix: string): Array<string> =>
  Object.entries(outcomes)
    .filter(([, outcome]) => typeof outcome === "object" && outcome !== null && "loads" in outcome)
    .map(([name]) => `${prefix}: ${name}`);

describe("every corpus definition that loads has a run below", () => {
  test("and no run is for a definition that does not load", () => {
    const loads = [...loading(WARP_OUTCOMES, "warp"), ...loading(DOC_OUTCOMES, "doc")];
    expect(Object.keys(WALKS).sort()).toEqual(loads.sort());
  });
});

describe("a corpus definition runs from its automation to `end`", () => {
  dbTest.each(Object.keys(WALKS))("%s", async (name) => {
    const walk = WALKS[name]!;
    const world = corpusWorld(walk.tree(), walk.choices);
    const { db } = await freshDb();
    const run = await runToEnd(engineFor(db, world), db, world);

    const history = await historyOf(db, run);
    // A delivered run opens its pull request; one the delivery guardrail stops says why and opens none.
    const reachedDone = walk.final === "DONE";
    const reason = reachedDone ? "" : await lastReason(db, run);

    expect(history).toEqual(walk.history);
    expect(run.state).toBe(walk.final);
    expect(world.gh.pulls).toHaveLength(reachedDone ? 1 : 0);
    expect(reason).toContain(reachedDone ? "" : NO_VERIFIER);
    // Every Transition the script names was asked for, in order, and nothing was left unasked.
    expect(world.choices).toEqual([]);
  });
});

describe("our fixture with nested Scopes and Gates", () => {
  dbTest("runs from start to `end`, answering a Gate on the root Stage and one inside a Scope", async () => {
    // The drivers pick: the Scope's driver sends the work back once, then on to docs.
    const world = corpusWorld(OUR_FIXTURE, ["implement", "docs"]);
    const routed: Array<Dict> = [];
    const pick = world.results.transition!;
    world.results.transition = (call) => {
      routed.push(transitionContext(call));
      return pick(call);
    };
    const { db } = await freshDb();
    const engine = engineFor(db, world);
    const rootGate = await untilState(engine, db, world, "AWAIT_GATE");
    await engine.replyRun(rootGate.id, rootGate.state_seq, "go ahead");
    const scopeGate = await untilState(engine, db, world, "AWAIT_GATE");
    await engine.replyRun(scopeGate.id, scopeGate.state_seq, "revise the error message");
    const secondScopeGate = await untilState(engine, db, world, "AWAIT_GATE");
    await engine.replyRun(secondScopeGate.id, secondScopeGate.state_seq, "approve");
    const run = await runToEnd(engine, db, world);

    expect(rootGate.state_seq).toBeLessThan(scopeGate.state_seq);
    expect(await historyOf(db, run)).toEqual([
      "RECEIVED",
      "triage",
      "AWAIT_GATE",
      "triage",
      "work",
      "implement",
      "review",
      "AWAIT_GATE",
      "review",
      "implement",
      "review",
      "AWAIT_GATE",
      "review",
      "docs",
      "draft",
      "proof",
      "docs",
      "work",
      "verify",
      "OPEN_PR",
      "DONE",
    ]);
    // The Scope's driver reads each Gate reply of its Stage when it picks the Transition.
    expect(routed.flatMap(({ stage, gates }) => (stage === "review" ? [gates["design-check"].reply] : []))).toEqual([
      "revise the error message",
      "approve",
    ]);
    expect(run.state).toBe("DONE");
    expect(world.gh.pulls).toHaveLength(1);
    expect(world.choices).toEqual([]);
  });
});
