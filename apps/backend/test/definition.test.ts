/** The core loads any organization's definition from its directory, and only from it. */
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import * as config from "../src/config.js";
import { issueBranch } from "../src/gitops.js";
import { EVENTS } from "../src/templates.js";
import { runWith } from "./fixtures.js";
import { AUTOMATION, DEF, LEGACY_DEF, SHIPPED_DEF, copyDefinition, copyLegacyDefinition, read, tmpPath, validate, write } from "./helpers.js";

/** A copy of this repo's definition rewritten for another organization. */
function otherOrg(tmp: string): string {
  const d = copyDefinition(tmp);
  const cfg = config.load(DEF);
  const flt = cfg.issueTriggers()[0]!.filter;
  const [owner, name] = cfg.targetRepo.split("/");
  const f = join(d, "factory.yaml");
  write(f, read(f).replace(`owner: ${owner}\n    name: ${name}`, "owner: acme\n    name: api"));
  const a = join(d, AUTOMATION);
  let text = read(a).replaceAll(cfg.targetRepo, "acme/api");
  text = text.replace(`assignees: [${flt.assignees[0]}]`, "assignees: [acme-bot]");
  write(a, text.replace(`labels: ["${flt.labels[0]}"]`, 'labels: ["factory:Acme"]'));
  const r = join(d, "runners/linux-small.yaml");
  write(r, read(r).replace(`dockerImage: ${cfg.runner("linux-small").image}`, "dockerImage: acme/agent:1"));
  return d;
}

afterEach(() => vi.unstubAllEnvs());

describe("definition", () => {
  test("test_states_map_to_agents_by_agent_type", () => {
    const cfg = config.load(LEGACY_DEF);
    const byState: Record<string, string> = {};
    for (const s of Object.keys(config.STATE_AGENT)) byState[s] = cfg.agentForState(s).agentType;
    expect(byState).toEqual({ TRIAGE: "FOREMAN", PLAN: "FOREMAN", IMPLEMENT: "IMPLEMENT", VERIFY: "REVIEW", GRADE: "GRADER" });
    expect(cfg.agentForState("VERIFY").model).not.toBe(cfg.agentForState("IMPLEMENT").model);
    expect(cfg.agentForRole("coder")!.agentType).toBe("IMPLEMENT");
    expect(cfg.agentForRole("verifier")!.agentType).toBe("REVIEW");
  });

  test("test_plan_uses_a_spec_agent_when_the_definition_has_one", () => {
    const d = copyLegacyDefinition();
    mkdirSync(join(d, "agents/spec"));
    write(
      join(d, "agents/spec/agent.md"),
      "---\ndescription: Writes the implementation plan for the scoped deliverable.\nagentType: SPEC\n---\n# Spec\n",
    );
    const cfg = config.load(d);
    expect(cfg.agentForState("PLAN").agentType).toBe("SPEC");
    expect(cfg.agentForRole("planner")!.name).toBe("spec");
  });

  test("test_agent_prompt_is_the_body_without_license_comments", () => {
    const cfg = config.load(LEGACY_DEF);
    const p = cfg.agentForState("TRIAGE").prompt;
    expect(p.startsWith("# Foreman")).toBe(true);
    expect(p).not.toContain("<!--");
    expect(p).not.toContain("agentType");
  });

  test("test_runner_maps_to_a_sandbox_spec", () => {
    const cfg = config.load(LEGACY_DEF);
    const spec = cfg.runner(cfg.agentForState("IMPLEMENT").runner);
    expect(new Set(Object.keys(spec))).toEqual(new Set(["image", "cpu", "memory", "setup", "egress"]));
    expect(spec.memory.endsWith("Gi")).toBe(true);
  });

  test("test_sandbox_egress_is_core_hosts_plus_runner_hosts", () => {
    const cfg = config.load(DEF);
    const egress = cfg.runner(cfg.defaultRunner).egress;
    expect(egress.slice(0, cfg.egressAllow.length)).toEqual(cfg.egressAllow);
    const extra = new Set(egress.filter((h) => !cfg.egressAllow.includes(h)));
    expect(extra).toEqual(new Set(cfg.runners.get(cfg.defaultRunner)!.egress));
    expect(egress.length).toBe(new Set(egress).size);
  });

  test("test_trigger_is_issue_assigned_with_three_filters", () => {
    const cfg = config.load(DEF);
    const t = cfg.issueTriggers()[0]!;
    expect(new Set(Object.keys(t.filter))).toEqual(new Set(["repos", "assignees", "labels"]));
    expect(t.filter.repos).toContain(cfg.targetRepo);
    expect(cfg.issueTrigger(t.name).instruction.trim()).toBeTruthy();
  });

  test("test_another_organization_needs_no_core_change", () => {
    const tmp = tmpPath();
    const cfg = config.load(otherOrg(tmp));
    expect(cfg.targetRepo).toBe("acme/api");
    expect(cfg.issueTriggers()[0]!.filter).toEqual({ repos: ["acme/api"], assignees: ["acme-bot"], labels: ["factory:Acme"] });
    expect(cfg.runner(cfg.defaultRunner).image).toBe("acme/agent:1");
    expect(cfg.definitionDir).toBe(tmp);
    expect(cfg.version).not.toBe(config.load(DEF).version);
  });

  test("test_environment_does_not_change_definition_data", () => {
    const before = config.load(DEF);
    vi.stubEnv("FACTORY_TARGET_REPO", "acme/other");
    vi.stubEnv("FACTORY_TRIGGER_LABEL", "go");
    const after = config.load(DEF);
    expect([after.targetRepo, after.issueTriggers()]).toEqual([before.targetRepo, before.issueTriggers()]);
  });

  test("outside production, every automation label names the environment", () => {
    const prod = config.load(DEF).issueTriggers()[0]!.filter;
    vi.stubEnv("FACTORY_ENVIRONMENT", "staging");
    const staging = config.load(DEF).issueTriggers()[0]!.filter;
    expect(staging).toEqual({ ...prod, labels: prod.labels.map((l: string) => `${l}@staging`) });
  });

  test("test_issue_branch_name", () => {
    expect(issueBranch(12, "Add a palindrome helper!")).toBe("factory/issue-12-add-a-palindrome-helper");
    expect(issueBranch(3, "???")).toBe("factory/issue-3-change");
    expect(issueBranch(4, "x".repeat(200)).length).toBeLessThanOrEqual("factory/issue-4-".length + 40);
  });

  test("test_each_automation_with_an_issue_trigger_is_its_own_route", () => {
    const d = copyDefinition();
    const bug = join(d, "automations", "bug-assigned");
    mkdirSync(bug);
    let text = read(join(d, AUTOMATION));
    text = text.replace('labels: ["factory:Prumod"]', 'labels: ["factory:bug"]');
    const parts = text.split("---\n");
    // Python: text.split("---\n", 2)[1], the front matter between the first two separators.
    write(join(bug, "automation.md"), "---\n" + parts[1] + "---\nReproduce the bug first.\n");
    const cfg = config.load(d);
    expect(cfg.issueTriggers().map((t) => t.name)).toEqual(["bug-assigned", "issue-assigned"]);
    expect(cfg.issueTrigger("bug-assigned").filter.labels).toEqual(["factory:bug"]);
    expect(cfg.issueTrigger("bug-assigned").instruction).toBe("Reproduce the bug first.");
  });

  test("messages/ and prompts/ register one handler per event, and emitting renders it for a run", () => {
    const cfg = config.load(LEGACY_DEF);
    expect([...cfg.handlers.keys()].sort()).toEqual([...EVENTS].sort());
    const text = cfg.emit("escalated", runWith({ id: "run-1" }), { reason: "timed out" });
    expect(text).toContain("run-1");
    expect(text).toContain("timed out");
  });

  test("the validator rejects a stage file that does not parse and a stage without a prompt", () => {
    const d = copyDefinition();
    write(join(d, "stages", "triage.md"), "---\nworker: [unclosed\n---\n# Triage\n");
    rmSync(join(d, "stages", "verify.md"));
    const r = validate(d);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toMatch(/INVALID stages\/triage\.md: front matter is not valid YAML/);
    expect(r.stderr).toContain("INVALID factory.yaml: blueprint stage 'verify' has no inline prompt and no stages/verify.md");
  });

  test("the core cannot start when an event has no handler", () => {
    const d = copyLegacyDefinition();
    rmSync(join(d, "messages", "pr-opened.tsx"));
    expect(() => config.load(d)).toThrow(/no handler for event "pr-opened"/);
    const e = copyLegacyDefinition();
    rmSync(join(e, "prompts", "verify.tsx"));
    expect(() => config.load(e)).toThrow(/no handler for event "verify-prompt"/);
  });

  test("an event registered twice or an unknown event stops the load", () => {
    const d = copyLegacyDefinition();
    write(join(d, "messages", "extra.tsx"), 'export default (on) => { on("escalated", () => "again"); on("nope", () => "x"); };\n');
    expect(() => config.load(d)).toThrow(/messages\/extra\.tsx: event "escalated" already has a handler in messages\/escalated\.tsx/);
    expect(() => config.load(d)).toThrow(/messages\/extra\.tsx: unknown event "nope"/);
  });

  test("one file may register several events, under any name", () => {
    const d = copyLegacyDefinition();
    rmSync(join(d, "messages", "escalated.tsx"));
    rmSync(join(d, "messages", "rejected.tsx"));
    write(join(d, "messages", "stops.tsx"), 'export default (on) => { on("escalated", ({ reason }) => `E ${reason}`); on("rejected", ({ reason }) => `R ${reason}`); };\n');
    const cfg = config.load(d);
    expect(cfg.emit("escalated", runWith({}), { reason: "x" })).toBe("E x");
    expect(cfg.emit("rejected", runWith({}), { reason: "y" })).toBe("R y");
  });
});

describe("definition: gaps the Python tests do not cover", () => {
  test("the factory version is stable for one definition and changes with its content", () => {
    const d = copyLegacyDefinition();
    const v = config.load(d).version;
    expect(v).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(config.load(d).version).toBe(v);
    write(join(d, "messages", "escalated.tsx"), 'export default (on) => on("escalated", () => "Stopped");\n');
    expect(config.load(d).version).not.toBe(v);
  });

  test("a folder that holds factory.yaml is one definition; otherwise each subdirectory with one is", () => {
    const single = copyDefinition();
    expect(config.loadAll(single).map((c) => c.definitionDir)).toEqual([single]);
    const parent = tmpPath();
    mkdirSync(parent, { recursive: true });
    copyDefinition(join(parent, "one"));
    expect(config.loadAll(parent).map((c) => c.definitionDir)).toEqual([join(parent, "one")]);
  });

  test("scalar settings come from factory.yaml", () => {
    const cfg = config.load(DEF);
    expect(cfg.name).toBe("factory-test");
    expect(cfg.description).toBe(cfg.description.trim());
    expect(cfg.baseBranch).toBe("main");
    expect(cfg.protectedPaths.length).toBeGreaterThan(0);
    expect(Number.isInteger(cfg.limit("max_fix_attempts"))).toBe(true);
    expect(Number.isInteger(cfg.pollIntervalS)).toBe(true);
    expect(cfg.timeoutS("NO_SUCH_STATE")).toBe(3600);
    expect(cfg.sandboxUser).toHaveLength(2);
    expect(Object.keys(cfg.gitAuthorEnv).sort()).toEqual(["GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME"]);
    expect(Array.isArray(cfg.notifyEvents)).toBe(true);
    expect(Array.isArray(cfg.planApprovalRisks)).toBe(true);
    expect(typeof cfg.waitForChecks).toBe("boolean");
  });

  test("path helpers join the core and definition directories", () => {
    const cfg = config.load(DEF);
    expect(cfg.schemaPath("factory.schema.json")).toBe(join(cfg.coreDir, "schemas", "factory.schema.json"));
    expect(cfg.definitionPath("factory.yaml")).toBe(join(DEF, "factory.yaml"));
  });

  test("two agents of one type make the agent lookup fail", () => {
    const d = copyLegacyDefinition();
    const src = join(d, "agents/foreman");
    const dst = join(d, "agents/foreman-two");
    mkdirSync(dst);
    write(join(dst, "agent.md"), read(join(src, "agent.md")));
    expect(() => config.load(d).agentForState("TRIAGE")).toThrow(/at most one FOREMAN agent, found 2/);
  });

  test("a missing agent type makes the agent lookup fail; an unknown role has no agent", () => {
    const d = copyLegacyDefinition();
    rmSync(join(d, "agents/reviewer"), { recursive: true });
    const cfg = config.load(d);
    expect(() => cfg.agentForState("VERIFY")).toThrow(/no REVIEW agent for VERIFY/);
    expect(cfg.agentForRole("nobody")).toBeNull();
  });

  test("a definition without an issue_assigned automation has no triggers", () => {
    const d = copyDefinition();
    rmSync(join(d, "automations/issue-assigned"), { recursive: true });
    expect(() => config.load(d).issueTriggers()).toThrow(/no automation has a github issue_assigned trigger/);
  });

  test("an unknown automation has no issue trigger", () => {
    const cfg = config.load(DEF);
    expect(() => cfg.issueTrigger("nope")).toThrow();
  });

  test("emitting an unknown event is an error", () => {
    const cfg = config.load(DEF);
    expect(() => cfg.emit("nope" as never, runWith({}), {} as never)).toThrow(/no handler for event "nope"/);
  });

  test("a template may import only the core's \"factory\" module", () => {
    const d = copyLegacyDefinition();
    write(join(d, "messages", "escalated.tsx"), 'import { readFileSync } from "node:fs";\nexport default () => String(readFileSync);\n');
    expect(() => config.load(d)).toThrow(/escalated\.tsx/);
  });

  test("a template needs a default export function", () => {
    const d = copyLegacyDefinition();
    write(join(d, "prompts", "plan.tsx"), "export const Plan = () => <p>x</p>;\n");
    expect(() => config.load(d)).toThrow(/plan\.tsx: has no default export function/);
  });

  test("env reads the environment and fails when a variable has no value", () => {
    vi.stubEnv("FACTORY_TEST_VAR", "x");
    expect(config.env("FACTORY_TEST_VAR")).toBe("x");
    expect(config.env("FACTORY_TEST_UNSET_VAR", "fallback")).toBe("fallback");
    expect(() => config.env("FACTORY_TEST_UNSET_VAR")).toThrow(/not set/);
  });

  test("splitFrontMatter returns the whole text when there is no front matter", () => {
    expect(config.splitFrontMatter("# Title\n")).toEqual([null, "# Title\n"]);
    expect(config.splitFrontMatter("---\na: 1\n---\nbody\n")).toEqual([{ a: 1 }, "body\n"]);
  });

  test("loading reads only directories under agents/ and ignores stray files and dotfiles", () => {
    const d = copyLegacyDefinition();
    write(join(d, "agents", "README.md"), "not an agent\n");
    mkdirSync(join(d, "agents", ".hidden"));
    write(join(d, "agents", ".hidden", "agent.md"), "---\nagentType: SPEC\n---\nx\n");
    const cfg = config.load(d);
    expect([...cfg.agents.keys()].sort()).toEqual(readdirSync(join(LEGACY_DEF, "agents")).sort());
  });

  test("renaming the runner file removes the runner from the loaded definition", () => {
    const d = copyDefinition();
    renameSync(join(d, "runners/linux-small.yaml"), join(d, "runners/other.yaml"));
    const cfg = config.load(d);
    expect([...cfg.runners.keys()]).toEqual(["other"]);
    expect(() => cfg.runner("linux-small")).toThrow();
  });
});

describe("templates", () => {
  test("the chat's system prompt is the definition's chat-prompt template, rendered without a run for every factory", () => {
    const d = copyLegacyDefinition();
    write(join(d, "prompts/chat.tsx"), 'import type { On } from "factory";\nexport default (on: On) => on("chat-prompt", ({ factory, factories }) => <>{`You help with ${factory.targetRepo} among ${factories.map((f) => f.name).join(", ")}.`}</>);\n');
    const cfg = config.load(d);
    expect(cfg.chatPrompt([cfg, config.load(LEGACY_DEF)])).toBe(`You help with ${cfg.targetRepo} among ${cfg.name}, ${cfg.name}.`);
  });

  test("the chat runs on the definition's default model", () => {
    expect(config.load(DEF).defaultModel).toBe("claude-sonnet-5-5");
  });

  test("the event table lists every text the factory needs: its comments, the PR body, step prompts and the chat prompt", () => {
    expect([...EVENTS].sort()).toEqual(
      [
        "deliverable", "escalated", "needs-info", "operator-answer", "operator-retry", "plan-approval", "pr-body", "pr-opened", "rejected",
        "triage-prompt", "plan-prompt", "implement-prompt", "goal-round-prompt", "verify-prompt", "grade-prompt", "chat-prompt", "run-thread-prompt",
      ].sort(),
    );
  });
});

describe("stake scheduler settings", () => {
  const ANKI = {
    learning_steps_minutes: [1, 10],
    graduating_interval_days: 1,
    easy_interval_days: 4,
    starting_ease_percent: 250,
    easy_bonus_percent: 130,
    hard_interval_percent: 120,
    interval_modifier_percent: 100,
    relearning_steps_minutes: [10],
    new_interval_percent: 0,
    minimum_interval_days: 1,
    stuck_threshold_lapses: 8,
    max_gap_days: 60,
  };

  function withScheduler(block: string | null, src: string = DEF): string {
    const d = copyDefinition(tmpPath(), src);
    if (block !== null) write(join(d, "factory.yaml"), read(join(d, "factory.yaml")) + `\n${block}\n`);
    return d;
  }

  test("test_without_a_scheduler_block_every_setting_takes_the_anki_default", () => {
    expect(config.load(withScheduler(null)).scheduler).toEqual(ANKI);
  });

  test("test_a_setting_left_out_of_the_block_takes_its_default", () => {
    const d = withScheduler("scheduler:\n  easy_interval_days: 7\n  learning_steps_minutes: [2, 20, 200]");
    expect(config.load(d).scheduler).toEqual({ ...ANKI, easy_interval_days: 7, learning_steps_minutes: [2, 20, 200] });
  });

  const FULL_BLOCK = "scheduler:\n" + Object.entries(ANKI).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`).join("\n");

  // The shipped definition is v1alpha1 until the cutover (#155): this one stays red until then.
  test("test_the_shipped_definitions_validate_with_a_full_scheduler_block", () => {
    expect(validate(withScheduler(FULL_BLOCK, SHIPPED_DEF)).returncode).toBe(0);
  });

  test("test_the_fixture_definition_validates_with_a_full_scheduler_block", () => {
    const r = validate(withScheduler(FULL_BLOCK));
    expect(r.returncode, r.stderr).toBe(0);
  });

  test("test_validation_accepts_sub_100_hard_interval_and_empty_relearning_steps", () => {
    const r = validate(withScheduler("scheduler:\n  hard_interval_percent: 80\n  relearning_steps_minutes: []"));
    expect(r.returncode, r.stderr).toBe(0);
  });

  test.each([
    ["easy_interval_days", "easy_interval_days: soon"],
    ["starting_ease_percent", "starting_ease_percent: 100"],
    ["hard_interval_percent", "hard_interval_percent: 0"],
    ["learning_steps_minutes", "learning_steps_minutes: [1, 0]"],
    ["stuck_threshold_lapses", "stuck_threshold_lapses: 0"],
    ["max_gap_days", "max_gap_days: -1"],
    ["learning_steps_minutes", "learning_steps_minutes: 10"],
    ["easy_ease", "easy_ease: 1"],
  ])("test_validation_rejects_a_wrong_value_and_names_%s", (setting, line) => {
    const r = validate(withScheduler(`scheduler:\n  ${line}`));
    expect(r.returncode).not.toBe(0);
    expect(r.stderr).toContain(setting);
  });
});
