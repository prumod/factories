import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import { load } from "../src/config.js";
import { doImplement, doVerify } from "../src/steps.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { AUTHOR, remoteSha, sh } from "./fakes.js";
import { implementResult, moveRun, stepFor, world } from "./step-harness.js";

test("the registered definition is protected even with an empty list, while an adjacent edit reaches the remote", async () => {
  const factory = load(ENGINE_DEF, undefined, {
    repo: "prumod/factory-test",
    path: "config/[active]",
    sha: "a".repeat(40),
  });
  factory.raw.protected_paths = [];
  const scenario = await world("implement", {}, factory);
  const edit = (folder: string) => {
    scenario.results.implement = (call) =>
      implementResult(call, (repo) => {
        mkdirSync(join(repo, folder), { recursive: true });
        writeFileSync(join(repo, folder, "café\tworker.md"), "changed");
      });
    return doImplement(scenario.ctx, scenario.run, stepFor(scenario));
  };
  const denied = await edit("config/[active]");
  const ref = "refs/heads/" + scenario.branch;
  const before = remoteSha(scenario.remote, ref);
  const allowed = await edit("config/a");
  expect(denied).toMatchObject({ ok: false, reason: expect.stringContaining("protected paths") });
  expect(before).toBeNull();
  expect(allowed.ok).toBe(true);
  expect(remoteSha(scenario.remote, ref)).toBe(allowed.head_sha);
});

test("a rename out of the definition cannot be pushed, restored by Revert or verified after an external push", async () => {
  const scenario = await world("implement");
  const workspace = scenario.ctx.pushBroker.workspace(scenario.run);
  await workspace.checkoutWorkBranch();
  sh(
    workspace.path,
    "git checkout -q main && mkdir .prumod-factory && echo rules > .prumod-factory/factory.yaml && git add . && git commit -qm seed && git push -q origin main",
    AUTHOR,
  );
  await workspace.checkoutWorkBranch();
  sh(workspace.path, "git mv .prumod-factory/factory.yaml moved.yaml && git commit -qm move", AUTHOR);
  const head = sh(workspace.path, "git rev-parse HEAD");
  const reason = "change touches protected paths: .prumod-factory/factory.yaml";
  const refusal = await workspace.push(head).catch((error: unknown) => error);
  const revert = await workspace.revertTarget(head).catch((error: unknown) => error);
  const before = remoteSha(scenario.remote, "refs/heads/" + scenario.branch);
  sh(workspace.path, `git push -q origin HEAD:refs/heads/${scenario.branch}`, AUTHOR);
  const run = moveRun(scenario, "verify", { head_sha: head, branch: scenario.branch });
  const verdict = await doVerify(scenario.ctx, run, stepFor(scenario));
  expect(refusal).toMatchObject({ message: reason });
  expect(revert).toMatchObject({ message: reason });
  expect(before).toBeNull();
  expect(verdict.verdict).toBe("fail");
  expect(verdict.checks).toContainEqual({ name: "protected paths", result: "fail", detail: reason });
});
