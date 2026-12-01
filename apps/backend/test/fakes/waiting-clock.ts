import type { Clock } from "../../src/ctx.js";

/**
 * A clock whose sleeps only move time on and then run `onSleep`: the agent can end while an Orchestrator waits.
 * Its time is whole milliseconds, as Date.now() is, and a sleep moves it on by at least 1 ms, as a timer fires no
 * sooner. A clock of fractional milliseconds cannot move by a sleep below its precision (about 1e-10 ms near 1.6e6):
 * a wait for the last 1e-13 s of a step's time then never ends, and as no sleep yields to the event loop, nothing
 * times the test out.
 */
export class WaitingClock implements Clock {
  millis = 1_000_000;
  /** Each sleep's duration, as asked for. */
  slept: Array<number> = [];
  onSleep: () => Promise<void> = async () => undefined;

  now(): number {
    return this.millis;
  }

  async sleep(ms: number): Promise<void> {
    this.slept.push(ms);
    this.millis += Math.max(1, Math.ceil(ms));
    await this.onSleep();
  }
}
