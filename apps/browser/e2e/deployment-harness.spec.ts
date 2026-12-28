import { expect, test } from "@playwright/test";

import { Deployment } from "./deployment";

test.setTimeout(90_000);

test("closing a deployment whose factory already died by a signal returns", async () => {
  const deployment = new Deployment();
  await deployment.start();
  try {
    await expect(deployment.terminate("SIGTERM", 0)).rejects.toThrow("did not exit within 0 ms");
    await expect.poll(() => deployment.alive(), { timeout: 20_000 }).toBe(false);
  } finally {
    await deployment.close();
  }
});
