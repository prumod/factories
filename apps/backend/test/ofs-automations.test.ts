/**
 * Warp's automation syntax in a 0.1 definition (issue #329): filters as a plain list, `in` or `not_in`; the GitHub
 * events `issue_assigned`, `issue_labeled`, `issue_commented` and `pull_request_commented`; schedules written as
 * `provider: schedule`, `event: cron_fired`, `schedule: {cron}`; and `stage` for the Stage an automation starts at.
 *
 * Each test loads a definition from disk and polls its intake against the fake GitHub, so it proves what starts a run.
 */
import { describe, expect, test } from "vitest";

import { automationIntake } from "../src/adapters/automations.js";
import { GitHubIntake } from "../src/adapters/github.js";
import type { EventTrigger } from "../src/adapters/github.js";
import { load } from "../src/config.js";
import type { Dict } from "../src/config.js";
import type { Logger } from "../src/log.js";
import { FakeGitHub } from "./fakes.js";
import { validate } from "./helpers.js";
import { flatOfs, writeOfsFile } from "./ofs-definition.js";

const NOW = new Date("2026-11-25T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const REPO = "example/api";

const person = (login: string) => ({ type: "User", login });
const labeled = (name: string, at: string) => ({
  event: "labeled",
  label: { name },
  actor: person("alice"),
  created_at: at,
});
const assigned = (login: string, by: string, at: string) => ({
  event: "assigned",
  assignee: { login },
  actor: person(by),
  created_at: at,
});

/** A flat 0.1 definition whose automations are `automations` (front matter by name). */
function definition(automations: Record<string, string>): string {
  const root = flatOfs();
  for (const [name, front] of Object.entries(automations)) {
    writeOfsFile(root, `automations/${name}/automation.md`, `---\n${front}---\nStart.\n`);
  }
  return root;
}

const github = (event: string, filter: string) =>
  `triggers:\n  - provider: github\n    event: ${event}\n    filter: ${filter}\n`;

/** The (automation, issue number) pairs the definition's intake finds on `gh`. */
async function started(root: string, gh: FakeGitHub): Promise<Array<[string, number]>> {
  const polled = await automationIntake(load(root), gh, { now: () => NOW }).poll();
  return polled.map(([name, ticket]) => [name, ticket.number]);
}

describe("filters accept a plain list, in and not_in", () => {
  const events = (...extra: Array<Dict>) => [labeled("go", "2026-11-25T10:00:00Z"), ...extra];

  test.each([
    ["a plain list", "{repos: [example/api], labels: [go]}"],
    ["in", "{repos: {in: [example/api]}, labels: {in: [go]}}"],
    ["in with not_in", "{repos: [example/api], labels: {in: [go], not_in: [blocked]}}"],
  ])("%s: a matching issue starts a run", async (_form, filter) => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: events() });
    expect(await started(definition({ auto: github("issue_labeled", filter) }), gh)).toEqual([["auto", 1]]);
  });

  test("not_in: an issue that carries a not_in label starts no run, and one without it still does", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go", "blocked"], events: events() });
    gh.issue(2, { labels: ["go"], events: events() });
    const root = definition({
      auto: github("issue_labeled", "{repos: [example/api], labels: {in: [go], not_in: [blocked]}}"),
    });
    expect(await started(root, gh)).toEqual([["auto", 2]]);
  });

  test("not_in on assignees: an issue also assigned to a not_in login starts no run", async () => {
    const gh = new FakeGitHub(REPO);
    const timeline = [labeled("go", "2026-11-25T09:00:00Z"), assigned("dev", "alice", "2026-11-25T09:01:00Z")];
    gh.issue(1, { labels: ["go"], assignees: ["dev", "other"], events: timeline });
    gh.issue(2, { labels: ["go"], assignees: ["dev"], events: timeline });
    const root = definition({
      auto: github("issue_assigned", "{repos: [example/api], assignees: {in: [dev], not_in: [other]}, labels: [go]}"),
    });
    expect(await started(root, gh)).toEqual([["auto", 2]]);
  });

  test("not_in on authors: the person who assigned the issue is excluded", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: ["dev"],
      events: [labeled("go", "2026-11-25T09:00:00Z"), assigned("dev", "stranger", "2026-11-25T09:01:00Z")],
    });
    gh.issue(2, {
      labels: ["go"],
      assignees: ["dev"],
      events: [labeled("go", "2026-11-25T09:00:00Z"), assigned("dev", "maintainer", "2026-11-25T09:01:00Z")],
    });
    const root = definition({
      auto: github(
        "issue_assigned",
        "{repos: [example/api], assignees: [dev], labels: [go], authors: {not_in: [stranger]}}",
      ),
    });
    expect(await started(root, gh)).toEqual([["auto", 2]]);
  });

  test("not_in on a comment's author and on the issue's labels", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2);
    gh.issue(3, { labels: ["blocked"] });
    gh.comment(1, "excluded author", { login: "bot-owner", at: minutesAgo(5) });
    gh.comment(2, "fine", { login: "maintainer", at: minutesAgo(5) });
    gh.comment(3, "excluded label", { login: "maintainer", at: minutesAgo(5) });
    const root = definition({
      auto: github(
        "issue_commented",
        "{repos: [example/api], authors: {not_in: [bot-owner]}, labels: {not_in: [blocked]}}",
      ),
    });
    expect(await started(root, gh)).toEqual([["auto", 2]]);
  });

  test("not_in on repos: an automation that excludes the target repository starts no run", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: events() });
    const root = definition({ auto: github("issue_labeled", "{repos: {not_in: [example/api]}, labels: [go]}") });
    expect(await started(root, gh)).toEqual([]);
  });

  test("empty lists, null and empty matcher objects add no restriction", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], assignees: ["dev"], events: events() });
    const root = definition({
      auto: github(
        "issue_labeled",
        "{repos: [example/api], labels: [go], assignees: {}, authors: [], skip_bots: null}",
      ),
    });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });
});

describe("skip_bots: none lets a bot's assignment or labeling start a run", () => {
  const app = { type: "Bot", login: "factory-app[bot]" };
  const byBot = (name: string) => ({
    event: "labeled",
    label: { name },
    actor: app,
    created_at: "2026-11-25T10:00:00Z",
  });

  test("issue_labeled: a label the bot added starts a run, and authors still narrows it to that bot", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: [byBot("go")] });
    gh.issue(2, {
      labels: ["go"],
      events: [{ ...byBot("go"), actor: { type: "Bot", login: "other-app[bot]" } }],
    });
    const root = definition({
      auto: github(
        "issue_labeled",
        '{repos: [example/api], labels: [go], authors: ["factory-app[bot]"], skip_bots: none}',
      ),
    });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("issue_assigned: an assignment the bot made starts a run", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: ["dev"],
      events: [
        byBot("go"),
        { event: "assigned", assignee: { login: "dev" }, actor: app, created_at: "2026-11-25T10:01:00Z" },
      ],
    });
    const root = definition({
      auto: github("issue_assigned", "{repos: [example/api], labels: [go], assignees: [dev], skip_bots: none}"),
    });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("without it, the same bot's label starts no run", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: [byBot("go")] });
    const root = definition({ auto: github("issue_labeled", "{repos: [example/api], labels: [go], skip_bots: all}") });
    expect(await started(root, gh)).toEqual([]);
  });
});

describe("Warp's documented examples load and start runs (B1)", () => {
  test("issue_assigned with repos and labels and no assignee filter starts a run for any person's assignment", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["factory-ready"],
      assignees: ["anyone"],
      events: [labeled("factory-ready", "2026-11-25T09:00:00Z"), assigned("anyone", "alice", "2026-11-25T09:01:00Z")],
    });
    gh.issue(2, {
      labels: ["other"],
      assignees: ["anyone"],
      events: [labeled("other", "2026-11-25T09:00:00Z"), assigned("anyone", "alice", "2026-11-25T09:01:00Z")],
    });
    const root = definition({ auto: github("issue_assigned", "{repos: [example/api], labels: [factory-ready]}") });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("issue_assigned with only repos matches an assignment of any label", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { assignees: ["dev"], events: [assigned("dev", "alice", "2026-11-25T09:01:00Z")] });
    gh.issue(2, { assignees: [] });
    const root = definition({ auto: github("issue_assigned", "{repos: [example/api]}") });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("an exclusion-only issue_labeled trigger enumerates open issues and skips the excluded label", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: [labeled("go", "2026-11-25T09:00:00Z")] });
    gh.issue(2, { labels: ["go", "blocked"], events: [labeled("go", "2026-11-25T09:00:00Z")] });
    gh.issue(3, { labels: ["blocked"], events: [labeled("blocked", "2026-11-25T09:00:00Z")] });
    gh.issue(4, { labels: ["urgent"], events: [labeled("urgent", "2026-11-25T09:00:00Z")] });
    const root = definition({
      auto: github("issue_labeled", "{repos: [example/api], labels: {not_in: [blocked]}}"),
    });
    expect(await started(root, gh)).toEqual([
      ["auto", 1],
      ["auto", 4],
    ]);
  });

  test("an issue_labeled trigger with no labels filter matches any label a person added", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["anything"], events: [labeled("anything", "2026-11-25T09:00:00Z")] });
    gh.issue(2, { labels: [] });
    const root = definition({ auto: github("issue_labeled", "{repos: [example/api]}") });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("an inclusion list keeps the selective query: one search per listed value, never the whole repository", async () => {
    const gh = new FakeGitHub(REPO);
    const searches: Array<Record<string, unknown>> = [];
    const paged = gh.paged.bind(gh);
    gh.paged = (path, params) => {
      if (path.endsWith("/issues")) searches.push({ ...params });
      return paged(path, params);
    };
    const root = definition({
      labeled: github("issue_labeled", "{repos: [example/api], labels: [go, ship]}"),
      assigned: github("issue_assigned", "{repos: [example/api], assignees: [dev]}"),
      byLabel: github("issue_assigned", "{repos: [example/api], labels: [factory-ready]}"),
    });
    await started(root, gh);
    expect(searches.map((search) => Object.keys(search).sort().join())).not.toContain("direction,sort,state");
    expect(searches).toHaveLength(4);
  });
});

describe("an assignment that was undone starts no run (S10)", () => {
  const unassigned = (login: string, at: string) => ({
    event: "unassigned",
    assignee: { login },
    actor: person("alice"),
    created_at: at,
  });

  test("assigned to Dev, Dev removed, then the label go applied: no run, with or without an assignee filter", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: [],
      events: [
        assigned("dev", "alice", "2026-11-25T09:00:00Z"),
        unassigned("dev", "2026-11-25T09:30:00Z"),
        labeled("go", "2026-11-25T10:00:00Z"),
      ],
    });
    const byLabel = definition({ auto: github("issue_assigned", "{repos: [example/api], labels: [go]}") });
    const byAssignee = definition({
      auto: github("issue_assigned", "{repos: [example/api], assignees: [dev], labels: [go]}"),
    });
    expect([await started(byLabel, gh), await started(byAssignee, gh)]).toEqual([[], []]);
  });

  test("an assignment made again after the removal starts a run at the new assignment", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: ["dev"],
      events: [
        assigned("dev", "alice", "2026-11-25T09:00:00Z"),
        unassigned("dev", "2026-11-25T09:30:00Z"),
        labeled("go", "2026-11-25T10:00:00Z"),
        assigned("dev", "alice", "2026-11-25T11:00:00Z"),
      ],
    });
    const root = definition({ auto: github("issue_assigned", "{repos: [example/api], labels: [go]}") });
    const polled = await automationIntake(load(root), gh, { now: () => NOW }).poll();
    expect(polled.map(([name, ticket]) => [name, ticket.number, ticket.assigned_at])).toEqual([
      ["auto", 1, "2026-11-25T11:00:00Z"],
    ]);
  });

  test("one assignee removed while another stays: the run starts at the remaining assignment", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: ["ops"],
      events: [
        assigned("ops", "alice", "2026-11-25T09:00:00Z"),
        assigned("dev", "alice", "2026-11-25T09:10:00Z"),
        unassigned("dev", "2026-11-25T09:30:00Z"),
        labeled("go", "2026-11-25T10:00:00Z"),
      ],
    });
    const root = definition({ auto: github("issue_assigned", "{repos: [example/api], labels: [go]}") });
    const polled = await automationIntake(load(root), gh, { now: () => NOW }).poll();
    expect(polled.map(([name, ticket]) => [name, ticket.assigned_at])).toEqual([["auto", "2026-11-25T09:00:00Z"]]);
  });
});

describe("a listing or a timeline that reaches its cap is reported, not dropped silently", () => {
  const CAP = 1000;
  const warnings: Array<string> = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warning: (message) => void warnings.push(message),
    error: () => undefined,
    exception: () => undefined,
  };
  const trigger = (over: Partial<EventTrigger>): EventTrigger => ({
    name: "auto",
    event: "issue_labeled",
    assignees: [],
    labels: [],
    authors: [],
    ...over,
  });

  /** A GitHub whose listing and timelines hold `rows` rows each, with the cap they were asked for recorded. */
  function crowded(rows: number, asked: Array<number>): FakeGitHub {
    const gh = new FakeGitHub(REPO);
    gh.paged = async (path, _params, limit) => {
      asked.push(limit ?? -1);
      if (path.endsWith("/issues")) {
        return Array.from({ length: rows }, (_, index) => ({
          number: index + 1,
          title: "t",
          state: "open",
          labels: [{ name: "go" }],
          assignees: [],
        }));
      }
      return Array.from({ length: rows }, () => labeled("go", "2026-11-25T09:00:00Z"));
    };
    return gh;
  }

  test("an open-issue listing that reaches the cap warns with the trigger and the cap", async () => {
    warnings.length = 0;
    const asked: Array<number> = [];
    const intake = new GitHubIntake(crowded(CAP, asked), REPO, [trigger({ name: "wide" })], {
      now: () => NOW,
      log: logger,
    });
    await intake.poll();
    expect(
      warnings.filter(
        (message) => message.includes("wide") && message.includes(String(CAP)) && message.includes("listing"),
      ),
    ).toHaveLength(1);
    expect(asked).toContain(CAP);
  });

  test("a timeline that reaches the cap warns with the trigger, the issue and the cap", async () => {
    warnings.length = 0;
    const asked: Array<number> = [];
    const gh = crowded(CAP, asked);
    const listing = gh.paged;
    gh.paged = async (path, params, limit) =>
      path.endsWith("/issues") ? (await listing(path, params, limit)).slice(0, 1) : listing(path, params, limit);
    const intake = new GitHubIntake(gh, REPO, [trigger({ name: "deep" })], { now: () => NOW, log: logger });
    await intake.poll();
    expect(
      warnings.filter(
        (message) =>
          message.includes("deep") &&
          message.includes("#1") &&
          message.includes(String(CAP)) &&
          message.includes("timeline"),
      ),
    ).toHaveLength(1);
  });

  test("a listing and timelines below the cap warn about nothing", async () => {
    warnings.length = 0;
    const intake = new GitHubIntake(crowded(3, []), REPO, [trigger({ name: "small" })], {
      now: () => NOW,
      log: logger,
    });
    await intake.poll();
    expect(warnings).toEqual([]);
  });
});

describe("GitHub logins and repository names compare case-insensitively (S4)", () => {
  test("a not_in author excludes a comment whose login differs only in case", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2);
    gh.comment(1, "from the excluded person", { login: "Alice", at: minutesAgo(5) });
    gh.comment(2, "from someone else", { login: "Bob", at: minutesAgo(5) });
    const root = definition({ auto: github("issue_commented", "{repos: [example/api], authors: {not_in: [alice]}}") });
    expect(await started(root, gh)).toEqual([["auto", 2]]);
  });

  test("an in author matches a comment whose login differs only in case", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.comment(1, "hello", { login: "ALICE", at: minutesAgo(5) });
    const root = definition({ auto: github("issue_commented", "{repos: [example/api], authors: [alice]}") });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("assignees and the person who assigned compare without case", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: ["Dev"],
      events: [labeled("go", "2026-11-25T09:00:00Z"), assigned("Dev", "Maintainer", "2026-11-25T09:01:00Z")],
    });
    gh.issue(2, {
      labels: ["go"],
      assignees: ["Dev"],
      events: [labeled("go", "2026-11-25T09:00:00Z"), assigned("Dev", "Stranger", "2026-11-25T09:01:00Z")],
    });
    const root = definition({
      auto: github(
        "issue_assigned",
        "{repos: [example/api], assignees: [dev], labels: [go], authors: {in: [maintainer], not_in: [STRANGER]}}",
      ),
    });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("a repos filter matches the target repository whatever the case of its name", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: [labeled("go", "2026-11-25T09:00:00Z")] });
    const root = definition({
      included: github("issue_labeled", "{repos: [Example/API], labels: [go]}"),
      excluded: github("issue_labeled", "{repos: {not_in: [EXAMPLE/api]}, labels: [go]}"),
    });
    expect(await started(root, gh)).toEqual([["included", 1]]);
  });

  test.each([
    ["authors", "{repos: [example/api], authors: {in: [Alice], not_in: [alice]}}"],
    ["assignees", "{repos: [example/api], assignees: {in: [Dev], not_in: [dev]}, labels: [go]}"],
    ["repos", "{repos: {in: [Example/Api], not_in: [example/api]}, labels: [go]}"],
  ])("a %s login in both in and not_in is rejected even when the case differs", (_key, filter) => {
    expect(() => load(definition({ auto: github("issue_assigned", filter) }))).toThrow(/is in both in and not_in/);
  });
});

describe("a comment trigger follows only its declared filters (S5)", () => {
  test("an exclusion-only authors filter lets a collaborator who is not an owner or member start a run", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.comment(1, "from a collaborator", { login: "carol", at: minutesAgo(5), author_association: "COLLABORATOR" });
    const root = definition({
      auto: github("issue_commented", "{repos: [example/api], authors: {not_in: [blocked-user]}}"),
    });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("a comment trigger with no authors filter lets any person start a run", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.comment(1, "from a passer-by", { login: "carol", at: minutesAgo(5), author_association: "NONE" });
    const root = definition({ auto: github("issue_commented", "{repos: [example/api]}") });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });
});

describe("the GitHub events Warp names", () => {
  test("issue_assigned starts a run for an issue a person assigned", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: ["dev"],
      events: [labeled("go", "2026-11-25T09:00:00Z"), assigned("dev", "alice", "2026-11-25T09:01:00Z")],
    });
    const root = definition({
      auto: github("issue_assigned", "{repos: [example/api], assignees: [dev], labels: [go]}"),
    });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("issue_labeled starts a run for an issue a person labeled", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: [labeled("go", "2026-11-25T09:00:00Z")] });
    const root = definition({ auto: github("issue_labeled", "{repos: [example/api], labels: [go]}") });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("issue_commented starts a run for a comment on an issue, and not for one on a pull request", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2, { pull_request: true });
    gh.comment(1, "please look", { at: minutesAgo(5) });
    gh.comment(2, "please look", { at: minutesAgo(5) });
    const root = definition({ auto: github("issue_commented", "{repos: [example/api]}") });
    expect(await started(root, gh)).toEqual([["auto", 1]]);
  });

  test("pull_request_commented starts a run for a comment on a pull request, and not for one on an issue", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2, { pull_request: true });
    gh.comment(1, "please look", { at: minutesAgo(5) });
    gh.comment(2, "please look", { at: minutesAgo(5) });
    const root = definition({ auto: github("pull_request_commented", "{repos: [example/api]}") });
    expect(await started(root, gh)).toEqual([["auto", 2]]);
  });
});

describe("schedules", () => {
  const schedule = (cron: string, extra = "") =>
    `triggers:\n  - provider: schedule\n    event: cron_fired\n    schedule: {cron: '${cron}'}\n${extra}`;

  /** The refs the intake finds when polled at each of `times`, with the refs that appear at all. */
  async function refsAt(root: string, ...times: Array<string>): Promise<Array<Array<string>>> {
    const factory = load(root);
    const gh = new FakeGitHub(REPO);
    return Promise.all(
      times.map(async (time) =>
        (await automationIntake(factory, gh, { now: () => new Date(time) }).poll()).map(([, ticket]) => ticket.ref),
      ),
    );
  }

  test("@daily fires once per firing, however often the intake polls inside its window", async () => {
    const root = definition({ nightly: schedule("@daily") });
    const refs = await refsAt(root, "2026-11-25T00:01:00Z", "2026-11-25T00:06:00Z", "2026-11-25T00:11:00Z");
    expect(refs).toEqual(Array.from({ length: 3 }, () => ["schedule:nightly:20261125T0000Z"]));
    expect(await refsAt(root, "2026-11-26T00:02:00Z")).toEqual([["schedule:nightly:20261126T0000Z"]]);
    expect(await refsAt(root, "2026-11-25T12:00:00Z")).toEqual([[]]);
  });

  test("a five-field cron fires once per firing", async () => {
    const root = definition({ weekdays: schedule("30 9 * * 1-5") });
    const refs = await refsAt(root, "2026-11-25T09:31:00Z", "2026-11-25T09:40:00Z");
    expect(refs).toEqual(Array.from({ length: 2 }, () => ["schedule:weekdays:20261125T0930Z"]));
    expect(await refsAt(root, "2026-11-28T09:31:00Z")).toEqual([[]]);
  });

  test.each([
    ["@hourly", "2026-11-25T07:02:00Z", "20261125T0700Z"],
    ["@every 60m", "2026-11-25T07:02:00Z", "20261125T0700Z"],
    ["@every 1h", "2026-11-25T07:02:00Z", "20261125T0700Z"],
    ["@every 30m", "2026-11-25T07:32:00Z", "20261125T0730Z"],
    ["@every 6h", "2026-11-25T06:02:00Z", "20261125T0600Z"],
  ])("%s fires once per firing", async (cron, time, minute) => {
    const root = definition({ often: schedule(cron) });
    expect(await refsAt(root, time, new Date(Date.parse(time) + 60_000).toISOString())).toEqual(
      Array.from({ length: 2 }, () => [`schedule:often:${minute}`]),
    );
  });

  test("timezone is ours: the cron fires at local time", async () => {
    const root = definition({ morning: schedule("0 9 * * *", "    timezone: America/New_York\n") });
    expect(await refsAt(root, "2026-11-25T14:02:00Z", "2026-11-25T09:02:00Z")).toEqual([
      ["schedule:morning:20261125T1400Z"],
      [],
    ]);
  });
});

describe("an automation targets a Stage with stage", () => {
  test("a run of that automation starts at the Stage, and another automation at the Blueprint's start", () => {
    const root = definition({
      review: `stage: verify\n${github("issue_commented", "{repos: [example/api]}")}`,
      work: github("issue_labeled", "{repos: [example/api], labels: [go]}"),
    });
    const factory = load(root);
    expect([factory.entryStage("review"), factory.entryStage("work")]).toEqual(["verify", "implement"]);
  });
});

function rejects(root: string, reason: RegExp): void {
  const checked = validate(root);
  expect(() => load(root)).toThrow(reason);
  expect(checked.returncode).toBe(1);
  expect(checked.stderr).toMatch(reason);
}

describe("unknown events, keys and operators are rejected at load", () => {
  test.each<[string, string, RegExp]>([
    [
      "a misspelled comment event name",
      github("issue_comment", "{repos: [example/api]}"),
      /auto\/automation.md.*trigger 'github\/issue_comment' is not supported yet/,
    ],
    [
      "an event no provider has",
      github("issue_exploded", "{repos: [example/api]}"),
      /trigger 'github\/issue_exploded' is not supported yet/,
    ],
    [
      "a schedule event other than cron_fired",
      "triggers:\n  - {provider: schedule, event: tick}\n",
      /trigger 'schedule\/tick' is not supported yet/,
    ],
    [
      "a filter key the event does not have",
      github("issue_labeled", "{repos: [example/api], labels: [go], label: [go]}"),
      /auto\/automation.md.*unknown filter key 'label' for github\/issue_labeled/,
    ],
    [
      "a filter key that only another event has",
      github("issue_commented", "{repos: [example/api], assignees: [dev]}"),
      /unknown filter key 'assignees' for github\/issue_commented/,
    ],
    [
      "a filter key Warp has and this factory does not run yet",
      github("issue_commented", "{repos: [example/api], keywords: [retest]}"),
      /filter key 'keywords' is not supported yet/,
    ],
    [
      "skip_bots other than all",
      github("issue_commented", "{repos: [example/api], skip_bots: none}"),
      /filter key 'skip_bots' is not supported yet/,
    ],
    [
      "an operator other than in and not_in",
      github("issue_labeled", "{repos: [example/api], labels: {contains: [go]}}"),
      /filter 'labels': unknown operator 'contains'/,
    ],
    [
      "a value in both in and not_in",
      github("issue_labeled", "{repos: [example/api], labels: {in: [go], not_in: [go]}}"),
      /filter 'labels': 'go' is in both in and not_in/,
    ],
    [
      "a matcher that is not a list",
      github("issue_labeled", "{repos: [example/api], labels: go}"),
      /filter 'labels' must be a list or an in\/not_in object of strings/,
    ],
    [
      "a list with a value that is not a string",
      github("issue_labeled", "{repos: [example/api], labels: [3]}"),
      /filter 'labels' must be a list or an in\/not_in object of strings/,
    ],
    [
      "an event named after an inherited object property",
      github("toString", "{repos: [example/api]}"),
      /trigger 'github\/toString' is not supported yet/,
    ],
    [
      "keywords on a comment event, naming the key",
      github("pull_request_commented", "{repos: [example/api], keywords: [retest]}"),
      /filter key 'keywords' is not supported yet/,
    ],
    [
      "skip_bots self, naming the key",
      github("issue_labeled", "{repos: [example/api], labels: [go], skip_bots: self}"),
      /filter key 'skip_bots' is not supported yet/,
    ],
    [
      "a filter on a schedule",
      "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@daily'}, filter: {labels: [go]}}\n",
      /schedule triggers take no filter/,
    ],
    [
      "a schedule key on a github trigger",
      "triggers:\n  - {provider: github, event: issue_labeled, filter: {repos: [example/api], labels: [go]}, schedule: {cron: '@daily'}}\n",
      /\[OFS automation.schema.json\]/,
    ],
    [
      "a timezone on a github trigger",
      "triggers:\n  - {provider: github, event: issue_labeled, filter: {repos: [example/api], labels: [go]}, timezone: UTC}\n",
      /timezone belongs to schedule triggers/,
    ],
    [
      "a timezone that is not an IANA name",
      "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@daily'}, timezone: Mars/Base}\n",
      /timezone 'Mars\/Base' is not an IANA timezone name/,
    ],
    [
      "a cron with an out-of-range field",
      "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '61 * * * *'}}\n",
      /schedule cron '61 \* \* \* \*'.*minute/,
    ],
    [
      "an @every interval that no cron expression can express",
      "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@every 7m'}}\n",
      /schedule cron '@every 7m': .*not supported yet/,
    ],
    [
      "a named schedule, which would need its own identity",
      "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {name: nightly, cron: '@daily'}}\n",
      /schedule\.name is not supported yet \(schedule 'nightly'\)/,
    ],
    [
      "several schedules in one automation",
      "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@daily', name: first}}\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@hourly', name: second}}\n",
      /more than one schedule trigger in an automation is not supported yet/,
    ],
    [
      "a stage the Blueprint does not have",
      `stage: nowhere\n${github("issue_labeled", "{repos: [example/api], labels: [go]}")}`,
      /stage 'nowhere' is not a Stage of the Blueprint/,
    ],
  ])("%s", (_name, front, reason) => {
    rejects(definition({ auto: front }), reason);
  });
});
