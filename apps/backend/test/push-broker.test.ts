import { describe, expect, test } from "vitest";

import { createPushBroker, idleTogether } from "../src/push-broker.js";
import type { PushBroker } from "../src/push-broker.js";
import { MemDb } from "./fakes.js";

const RUN = "run-1";
const CFG = {
  currentTargetRepo: "example-org/example-repo",
  baseBranch: "main",
  protectedPaths: [],
  gitAuthorEnv: {},
};

/** A push lock taken on `broker` in the background: `held` resolves once it is taken, `release` lets it go. */
function takeLock(broker: PushBroker): { held: Promise<void>; release: () => void; done: Promise<unknown> } {
  let release: () => void = () => undefined;
  let markHeld: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const done = broker.fenced(
    RUN,
    () => undefined,
    () => {
      markHeld();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
  );
  return { held, release: () => release(), done };
}

/** Whether `promise` has settled within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const pending = Symbol("pending");
  const first = await Promise.race([
    promise,
    new Promise((resolve) => {
      setTimeout(resolve, ms, pending);
    }),
  ]);
  return first !== pending;
}

/** `count` brokers over one database that holds the run they lock. */
function brokersOver(count: number): Array<PushBroker> {
  const db = new MemDb();
  db.addRun({ id: RUN, ticket: { ref: "example-org/example-repo#7", number: 7, title: "Add subtraction" } });
  return Array.from({ length: count }, () => createPushBroker({ db: db.asDb(), ["cfg"]: CFG }));
}

describe("idleTogether", () => {
  test("true at once when no broker holds a push lock", async () => {
    const [broker] = brokersOver(1);
    expect(await idleTogether([broker!], 5000)).toBe(true);
  });

  test("false when a push lock is still held at the bound", async () => {
    const [broker] = brokersOver(1);
    const lock = takeLock(broker!);
    await lock.held;
    const result = await idleTogether([broker!], 100);
    lock.release();
    await lock.done;
    expect(result).toBe(false);
  });

  test("waits for a broker that takes its lock after the wait began, once the other broker is idle", async () => {
    const [first, second] = brokersOver(2);
    const secondLock = takeLock(second!);
    await secondLock.held;
    // The first broker is idle when the wait starts; it takes a lock afterwards, while the second one is still held.
    const wait = idleTogether([first!, second!], 5000);
    const firstLock = takeLock(first!);
    await firstLock.held;
    secondLock.release();
    await secondLock.done;

    const settledWhileFirstHeld = await settlesWithin(wait, 200);
    firstLock.release();
    await firstLock.done;

    expect(settledWhileFirstHeld).toBe(false);
    expect(await wait).toBe(true);
  });
});

describe("fenced", () => {
  test("passes the freshly loaded Run into work so concurrent run.pr updates are preserved", async () => {
    const db = new MemDb();
    db.addRun({
      id: RUN,
      ticket: { ref: "example-org/example-repo#7", number: 7, title: "Add subtraction" },
      pr: { number: 12, ci: "pending" },
    });
    const broker = createPushBroker({ db: db.asDb(), ["cfg"]: CFG });
    // Simulate a concurrent PR update landing before fenced() acquires the lock.
    await db.asDb().updateRun(RUN, { pr: { number: 12, ci: "success", awaiting_merge: true } });

    const observed = await broker.fenced(
      RUN,
      () => undefined,
      async (current) => {
        await db.asDb().updateRun(RUN, { pr: { ...current.pr, risk: { overall: "low" } } });
        return current;
      },
    );
    const stored = await db.asDb().getRun(RUN);

    expect(observed.pr).toEqual({ number: 12, ci: "success", awaiting_merge: true });
    expect(stored?.pr).toEqual({
      number: 12,
      ci: "success",
      awaiting_merge: true,
      risk: { overall: "low" },
    });
  });
});
