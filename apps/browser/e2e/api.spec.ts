import { expect, test } from "@playwright/test";

test("dashboard API requests without a session are rejected", async ({ page }) => {
  for (const path of [
    "/api/dashboard/me",
    "/api/dashboard/factories",
    "/api/dashboard/runs",
    "/api/dashboard/factories/e2e-factory/stakes",
    "/api/dashboard/factories/e2e-factory/definition",
    "/api/dashboard/factories/e2e-factory/definition/file?path=factory.yaml",
    "/api/dashboard/factories/e2e-factory/settings",
    "/api/dashboard/runs/run-1/tries/step-1/transcript",
  ]) {
    const r = await page.request.get(path);
    expect(r.status(), path).toBe(401);
    expect(await r.json(), path).toEqual({ error: "sign in required" });
  }

  // A session cookie the backend did not sign is no session.
  const forged = { Cookie: "__Host-factory_session=eyJsb2dpbiI6ImFkYS1vcGVyYXRvciJ9.forged" };
  expect((await page.request.get("/api/dashboard/me", { headers: forged })).status()).toBe(401);
});
