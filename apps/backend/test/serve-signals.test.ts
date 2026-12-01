import { constants } from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";

import { stopOnShutdownSignals } from "../src/cli.js";

/** Poll until `done()`; a test's own bound, not a product timeout. */
async function until(done: () => boolean, what: string, limitMs = 5000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

/** The exit code of a process a signal ends: 128 plus the signal's number. */
const exitCodeOf = (signal: "SIGTERM" | "SIGINT") => 128 + constants.signals[signal];

describe("stopOnShutdownSignals", () => {
  let dispose: () => void = () => undefined;
  afterEach(() => {
    dispose();
  });

  test("the first shutdown signal asks for a stop, and does not exit", async () => {
    const stop = new AbortController();
    const exit = vi.fn();
    dispose = stopOnShutdownSignals(stop, exit);

    process.kill(process.pid, "SIGTERM");
    await until(() => stop.signal.aborted, "the stop");

    expect(exit).not.toHaveBeenCalled();
  });

  test("a second signal of the other kind exits at once: SIGTERM, then SIGINT", async () => {
    const stop = new AbortController();
    const exit = vi.fn();
    dispose = stopOnShutdownSignals(stop, exit);

    process.kill(process.pid, "SIGTERM");
    await until(() => stop.signal.aborted, "the stop");
    process.kill(process.pid, "SIGINT");
    await until(() => exit.mock.calls.length > 0, "the exit");

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(exitCodeOf("SIGINT"));
  });

  test("a second signal of the other kind exits at once: SIGINT, then SIGTERM", async () => {
    const stop = new AbortController();
    const exit = vi.fn();
    dispose = stopOnShutdownSignals(stop, exit);

    process.kill(process.pid, "SIGINT");
    await until(() => stop.signal.aborted, "the stop");
    process.kill(process.pid, "SIGTERM");
    await until(() => exit.mock.calls.length > 0, "the exit");

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(exitCodeOf("SIGTERM"));
  });

  test("a second signal of the same kind exits at once too", async () => {
    const stop = new AbortController();
    const exit = vi.fn();
    dispose = stopOnShutdownSignals(stop, exit);

    process.kill(process.pid, "SIGTERM");
    await until(() => stop.signal.aborted, "the stop");
    process.kill(process.pid, "SIGTERM");
    await until(() => exit.mock.calls.length > 0, "the exit");

    expect(exit).toHaveBeenCalledWith(exitCodeOf("SIGTERM"));
  });
});
