/**
 * The deployment harness's own cleanup (spec #282, ticket #287): a factory that has already ended by a signal does not hang
 * closing its deployment, and closing it always ends the factory's agents.
 */
import { expect, test } from "@playwright/test";

import { Deployment } from "./deployment";

test.setTimeout(90_000);

test("closing a deployment whose factory already died by a signal returns", async () => {
  const deployment = new Deployment();
  await deployment.start();
  try {
    // The factory cannot exit within 0 ms: terminate sends SIGKILL and throws, and the factory ends by that signal.
    await expect(deployment.terminate("SIGTERM", 0)).rejects.toThrow("did not exit within 0 ms");
    await expect.poll(() => deployment.alive(), { timeout: 20_000 }).toBe(false);
  } finally {
    await deployment.close();
  }
});
