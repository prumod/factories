import type { Clock } from "../../src/ctx.js";

export class WaitingClock implements Clock {
  millis = 1_000_000;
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
