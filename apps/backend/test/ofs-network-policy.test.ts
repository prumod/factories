import { expect, test } from "vitest";

import { load } from "../src/config.js";
import type { Dict } from "../src/config.js";
import { sandboxSpec } from "../src/opensandbox.js";
import { AgentSandbox } from "../src/sandbox-runner.js";
import { flatOfs, writeOfsFile } from "./ofs-definition.js";
import { stepFor, world } from "./step-harness.js";

async function workerSandboxSpec(root: string, stage = "implement") {
  const runWorld = await world(stage, {}, load(root));
  const step = stepFor(runWorld);
  await AgentSandbox.use(runWorld.ctx, runWorld.run, step, async () => {});
  const created = runWorld.sb.created[0];
  if (!created) throw new Error("Fixture failed: the Worker did not start a sandbox");
  return sandboxSpec(created);
}

const coreHosts = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "api.anthropic.com",
  "daily-cloudcode-pa.googleapis.com",
  "oauth2.googleapis.com",
];

test("a Worker without a policy gets only the core allowlist", async () => {
  const root = flatOfs();
  const spec = await workerSandboxSpec(root);

  // communication verification
  expect(spec.networkPolicy).toEqual({
    defaultAction: "deny",
    egress: coreHosts.map((host) => ({ action: "allow", target: host })),
  });
});

test("a Worker's allowedHosts replaces the factory's in its sandbox spec", async () => {
  const root = flatOfs((definition: Dict) => {
    definition.networkPolicy = { allowedHosts: ["factory.example"], deniedHosts: ["github.com"] };
  });
  writeOfsFile(
    root,
    "workers/builder/worker.md",
    "---\nworkerRole: implement\nnetworkPolicy:\n  allowedHosts: [worker.example, github.com, blocked.example]\n  deniedHosts: [api.github.com, blocked.example]\n---\nBuild.\n",
  );
  writeOfsFile(root, "workers/checker/worker.md", "---\nworkerRole: verify\nnetworkPolicy: null\n---\nVerify.\n");
  const workerSpec = await workerSandboxSpec(root);
  const inheritedSpec = await workerSandboxSpec(root, "verify");

  // communication verification
  expect(workerSpec.networkPolicy).toEqual({
    defaultAction: "deny",
    egress: [...coreHosts.filter((host) => host !== "api.github.com"), "worker.example"].map((host) => ({
      action: "allow",
      target: host,
    })),
  });
  expect(inheritedSpec.networkPolicy).toEqual({
    defaultAction: "deny",
    egress: [...coreHosts.filter((host) => host !== "github.com"), "factory.example"].map((host) => ({
      action: "allow",
      target: host,
    })),
  });
});

test("an empty factory networkPolicy and an omitted policy give the same sandbox spec", async () => {
  const omitted = await workerSandboxSpec(flatOfs());
  const empty = await workerSandboxSpec(
    flatOfs((definition: Dict) => {
      definition.networkPolicy = {};
    }),
  );

  // communication verification
  expect(empty).toEqual(omitted);
});

test("an empty Worker networkPolicy clears the factory policy", async () => {
  const omitted = await workerSandboxSpec(flatOfs());
  const root = flatOfs((definition: Dict) => {
    definition.networkPolicy = { allowedHosts: ["factory.example"] };
  });
  writeOfsFile(root, "workers/builder/worker.md", "---\nworkerRole: implement\nnetworkPolicy: {}\n---\nBuild.\n");
  const empty = await workerSandboxSpec(root);

  // communication verification
  expect(empty).toEqual(omitted);
});

test("networkPolicy hosts match case-insensitively", async () => {
  const root = flatOfs((definition: Dict) => {
    definition.networkPolicy = { allowedHosts: ["Example.COM", "example.com"], deniedHosts: ["GitHub.com"] };
  });
  const spec = await workerSandboxSpec(root);

  // communication verification
  expect(spec.networkPolicy).toEqual({
    defaultAction: "deny",
    egress: [...coreHosts.filter((host) => host !== "github.com"), "example.com"].map((target) => ({
      action: "allow",
      target,
    })),
  });
});
