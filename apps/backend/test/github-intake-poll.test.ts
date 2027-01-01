/**
 * Verification of optimized GitHubIntake.poll:
 * - Requirement 1: exact equivalence (tickets, order, assigned_at, warnings) proven by a seeded randomized test
 *   across all four trigger events and filters, plus 1-second timestamp resolution and unbumped-updated_at guards.
 * - Requirement 2: mid-poll mutations between requests are picked up at the latest by the next poll.
 * - Requirement 3: bounded memory (MAX_TIMELINE_CACHE), eviction when issues stop matching, repository rename safety,
 *   shared issues across triggers, and clean cold-start recovery after a restart.
 * - Requirement 4: POLL_ROW_CAP warnings preserved on cache hits and comment listing cap falls back to per-issue reads.
 * - Requirement 5: failed polls (rate limit / dropped connection) leave remembered state untouched and keep parallelism bounded.
 */
import { describe, expect, test } from "vitest";

import {
  GitHubError,
  GitHubIntake,
  MAX_TIMELINE_CACHE,
  POLL_CONCURRENCY,
  POLL_ROW_CAP,
  TIMELINE_MAX_TTL_MS,
  TIMELINE_SETTLE_MS,
} from "../src/adapters/github.js";
import type { EventTrigger, GitHubApi, Params, RequestOptions, TimelineEvent } from "../src/adapters/github.js";
import { marker } from "../src/adapters/intake.js";
import type { Logger } from "../src/log.js";

interface SimulatedIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: Array<string>;
  assignees: Array<string>;
  createdAt: string;
  updatedAt: string;
  pullRequest: boolean;
  events: Array<TimelineEvent>;
}

interface SimulatedComment {
  id: number;
  issueNumber: number;
  body: string;
  createdAt: string;
  author: string;
  actorType: "User" | "Bot";
}

function toIsoSecond(epochMs: number): string {
  const wholeSecondsMs = Math.floor(epochMs / 1000) * 1000;
  return new Date(wholeSecondsMs).toISOString().replace(".000Z", "Z");
}

function captureLogger(): { logger: Logger; warnings: Array<string> } {
  const warnings: Array<string> = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warning: (message) => void warnings.push(message),
    error: () => undefined,
    exception: () => undefined,
  };
  return { logger, warnings };
}

/** In-memory GitHub REST simulator supporting pagination, state=all, since, sort/direction, labels and assignees. */
class SimulatedGitHub implements GitHubApi {
  readonly issues = new Map<number, SimulatedIssue>();
  readonly comments: Array<SimulatedComment> = [];
  readonly recordedPaths: Array<string> = [];
  repoName: string;
  repoId: number;
  onRequest?: (method: string, path: string, params: Params) => Promise<void> | void;

  private nextCommentId = 1;
  private nextEventId = 1;

  constructor(repoName: string, repoId = 101) {
    this.repoName = repoName;
    this.repoId = repoId;
  }

  upsertIssue(issueNumber: number, init: Partial<SimulatedIssue> = {}): SimulatedIssue {
    const record: SimulatedIssue = {
      number: issueNumber,
      title: `Issue ${issueNumber}`,
      body: `Body for ${issueNumber}`,
      state: "open",
      labels: [],
      assignees: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      pullRequest: false,
      events: [],
      ...init,
    };
    this.issues.set(issueNumber, record);
    return record;
  }

  addLabel(
    issueNumber: number,
    labelName: string,
    actor: { login: string; type: "User" | "Bot" },
    atIso: string,
    bumpUpdatedAt = true,
  ): void {
    const record = this.issues.get(issueNumber);
    if (!record) return;
    if (!record.labels.includes(labelName)) record.labels.push(labelName);
    record.events.push({
      id: this.nextEventId++,
      event: "labeled",
      label: { name: labelName },
      actor: { login: actor.login, type: actor.type },
      created_at: atIso,
    });
    if (bumpUpdatedAt) record.updatedAt = atIso;
  }

  removeLabel(
    issueNumber: number,
    labelName: string,
    actor: { login: string; type: "User" | "Bot" },
    atIso: string,
    bumpUpdatedAt = true,
  ): void {
    const record = this.issues.get(issueNumber);
    if (!record) return;
    record.labels = record.labels.filter((existing) => existing !== labelName);
    record.events.push({
      id: this.nextEventId++,
      event: "unlabeled",
      label: { name: labelName },
      actor: { login: actor.login, type: actor.type },
      created_at: atIso,
    });
    if (bumpUpdatedAt) record.updatedAt = atIso;
  }

  assignUser(
    issueNumber: number,
    assigneeLogin: string,
    actor: { login: string; type: "User" | "Bot" },
    atIso: string,
    bumpUpdatedAt = true,
  ): void {
    const record = this.issues.get(issueNumber);
    if (!record) return;
    if (!record.assignees.some((existing) => existing.toLowerCase() === assigneeLogin.toLowerCase())) {
      record.assignees.push(assigneeLogin);
    }
    record.events.push({
      id: this.nextEventId++,
      event: "assigned",
      assignee: { login: assigneeLogin },
      actor: { login: actor.login, type: actor.type },
      created_at: atIso,
    });
    if (bumpUpdatedAt) record.updatedAt = atIso;
  }

  unassignUser(
    issueNumber: number,
    assigneeLogin: string,
    actor: { login: string; type: "User" | "Bot" },
    atIso: string,
    bumpUpdatedAt = true,
  ): void {
    const record = this.issues.get(issueNumber);
    if (!record) return;
    record.assignees = record.assignees.filter((existing) => existing.toLowerCase() !== assigneeLogin.toLowerCase());
    record.events.push({
      id: this.nextEventId++,
      event: "unassigned",
      assignee: { login: assigneeLogin },
      actor: { login: actor.login, type: actor.type },
      created_at: atIso,
    });
    if (bumpUpdatedAt) record.updatedAt = atIso;
  }

  addComment(
    issueNumber: number,
    body: string,
    actor: { login: string; type: "User" | "Bot" },
    atIso: string,
    bumpUpdatedAt = true,
  ): void {
    const record = this.issues.get(issueNumber);
    if (!record) return;
    const commentId = this.nextCommentId++;
    this.comments.push({
      id: commentId,
      issueNumber,
      body,
      createdAt: atIso,
      author: actor.login,
      actorType: actor.type,
    });
    if (bumpUpdatedAt) record.updatedAt = atIso;
  }

  private serializeIssue(record: SimulatedIssue): Record<string, unknown> {
    return {
      number: record.number,
      title: record.title,
      body: record.body,
      state: record.state,
      html_url: `https://github.example.test/${this.repoName}/issues/${record.number}`,
      user: { login: "opener", type: "User" },
      labels: record.labels.map((name) => ({ name })),
      assignees: record.assignees.map((login) => ({ login })),
      created_at: record.createdAt,
      updated_at: record.updatedAt,
      ...(record.pullRequest ? { pull_request: {} } : {}),
    };
  }

  async paged(path: string, params: Params = {}, limit = POLL_ROW_CAP): Promise<Array<any>> {
    await this.onRequest?.("GET", path, params);
    this.recordedPaths.push(path);

    if (path === `/repos/${this.repoName}/issues`) {
      const stateFilter = String(params.state ?? "open");
      const sinceFilter = params.since === undefined ? null : String(params.since);
      const labelFilter = params.labels === undefined ? null : String(params.labels).split(",");
      const assigneeFilter = params.assignee === undefined ? null : String(params.assignee).toLowerCase();
      const sortField = String(params.sort ?? "created");
      const direction = String(params.direction ?? "desc");

      const matching = [...this.issues.values()]
        .filter((record) => {
          if (stateFilter !== "all" && record.state !== stateFilter) return false;
          if (sinceFilter !== null && Date.parse(record.updatedAt) < Date.parse(sinceFilter)) return false;
          if (labelFilter !== null && !labelFilter.every((needed) => record.labels.includes(needed))) return false;
          if (
            assigneeFilter !== null &&
            !record.assignees.some((existing) => existing.toLowerCase() === assigneeFilter)
          ) {
            return false;
          }
          return true;
        })
        .sort((left, right) => {
          const leftValue = sortField === "updated" ? left.updatedAt : left.createdAt;
          const rightValue = sortField === "updated" ? right.updatedAt : right.createdAt;
          const cmp = leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : left.number - right.number;
          return direction === "asc" ? cmp : -cmp;
        });

      return matching.slice(0, limit).map((record) => this.serializeIssue(record));
    }

    if (path === `/repos/${this.repoName}/issues/comments`) {
      const sinceFilter = params.since === undefined ? null : String(params.since);
      return this.comments
        .filter((comment) => sinceFilter === null || Date.parse(comment.createdAt) >= Date.parse(sinceFilter))
        .slice(0, limit)
        .map((comment) => ({
          id: comment.id,
          body: comment.body,
          created_at: comment.createdAt,
          user: { login: comment.author, type: comment.actorType },
          issue_url: `https://api.github.com/repos/${this.repoName}/issues/${comment.issueNumber}`,
        }));
    }

    const issuePrefix = `/repos/${this.repoName}/issues/`;
    const eventsMatch = path.startsWith(issuePrefix) ? /^(\d+)\/events$/.exec(path.slice(issuePrefix.length)) : null;
    if (eventsMatch) {
      const issueNumber = Number(eventsMatch[1]);
      const record = this.issues.get(issueNumber);
      return (record?.events ?? []).slice(0, limit);
    }

    throw new Error(`SimulatedGitHub: unexpected paged path ${path}`);
  }

  async json(method: string, path: string, opts: RequestOptions = {}): Promise<any> {
    await this.onRequest?.(method, path, opts.params ?? {});
    this.recordedPaths.push(path);

    if (method === "GET" && (path === `/repos/${this.repoName}` || path === `/repositories/${this.repoId}`)) {
      return { id: this.repoId, full_name: this.repoName };
    }

    const issuePrefix = `/repos/${this.repoName}/issues/`;
    const issueMatch = path.startsWith(issuePrefix) ? /^(\d+)$/.exec(path.slice(issuePrefix.length)) : null;
    if (method === "GET" && issueMatch) {
      const record = this.issues.get(Number(issueMatch[1]));
      if (!record) throw new GitHubError(`GET ${path}: HTTP 404`, 404, '{"message":"Not Found"}');
      return this.serializeIssue(record);
    }

    throw new Error(`SimulatedGitHub: unexpected json ${method} ${path}`);
  }

  async text(path: string): Promise<string> {
    throw new Error(`SimulatedGitHub: unexpected text ${path}`);
  }
}

/** Deterministic Mulberry32 PRNG for reproducible randomized equivalence testing. */
function mulberry32(initialSeed: number): () => number {
  let state = initialSeed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<Item>(rng: () => number, items: ReadonlyArray<Item>): Item {
  return items[Math.floor(rng() * items.length)]!;
}

describe("GitHubIntake.poll optimization", () => {
  test("requirement 1: seeded randomized equivalence against the flag-off path, across all 4 trigger events, filters and clock jumps", async () => {
    const seed = Number(process.env.GITHUB_INTAKE_SEED ?? 20_261_227);
    console.info(`github-intake randomized equivalence seed=${seed}`);
    const rng = mulberry32(seed);

    const repo = "acme/api";
    const github = new SimulatedGitHub(repo);
    const triggers: Array<EventTrigger> = [
      {
        name: "bot-incident",
        event: "issue_labeled",
        assignees: [],
        labels: ["incident"],
        authors: ["factory-app[bot]"],
        skipBots: "none",
      },
      {
        name: "assigned-work",
        event: "issue_assigned",
        assignees: ["dev-a", "dev-b"],
        labels: ["ready"],
        authors: ["alice", "bob"],
        exclude: { assignees: ["blocked-dev"], labels: ["wip"], authors: ["mallory"] },
      },
      {
        name: "labeled-work",
        event: "issue_labeled",
        assignees: [],
        labels: ["ready", "urgent"],
        authors: [],
        exclude: { assignees: ["blocked-dev"], labels: ["wip"], authors: ["mallory"] },
      },
      {
        name: "issue-reply",
        event: "issue_comment",
        assignees: [],
        labels: [],
        authors: [],
        exclude: { assignees: [], labels: ["mute"], authors: ["mallory"] },
      },
      {
        name: "pr-reply",
        event: "pr_comment",
        assignees: [],
        labels: [],
        authors: ["alice", "bob"],
      },
    ];

    let clockMs = Date.parse("2026-12-26T10:00:00Z");
    const optLogs = captureLogger();
    const legacyLogs = captureLogger();
    const optimized = new GitHubIntake(github, repo, triggers, {
      now: () => new Date(clockMs),
      log: optLogs.logger,
      optimize: true,
    });
    const legacy = new GitHubIntake(github, repo, triggers, {
      now: () => new Date(clockMs),
      log: legacyLogs.logger,
      optimize: false,
    });

    const actors = [
      { login: "alice", type: "User" as const },
      { login: "bob", type: "User" as const },
      { login: "mallory", type: "User" as const },
      { login: "factory-app[bot]", type: "Bot" as const },
      { login: "other-bot[bot]", type: "Bot" as const },
    ];
    const allLabels = ["incident", "ready", "urgent", "wip", "mute", "docs"];
    const allAssignees = ["dev-a", "dev-b", "blocked-dev", "someone"];

    let nextIssue = 1;
    // Seed 14 initial issues/PRs older than TIMELINE_SETTLE_MS so steady-state cache hits occur immediately.
    const seedTime = toIsoSecond(clockMs - 300_000);
    for (let count = 0; count < 14; count++) {
      const issueNumber = nextIssue++;
      const isPullRequest = rng() < 0.25;
      github.upsertIssue(issueNumber, {
        createdAt: seedTime,
        updatedAt: seedTime,
        pullRequest: isPullRequest,
      });
      if (rng() < 0.7) github.addLabel(issueNumber, pick(rng, allLabels), pick(rng, actors), seedTime);
      if (rng() < 0.6) github.assignUser(issueNumber, pick(rng, allAssignees), pick(rng, actors), seedTime);
      if (rng() < 0.4) github.addComment(issueNumber, "initial note", pick(rng, actors), seedTime);
    }

    const clockStepsMs = [0, 1000, 20_000, 20_000, 75_000, 310_000];
    let optimizedRequests = 0;
    let legacyRequests = 0;
    const mismatches: Array<string> = [];

    for (let round = 0; round < 45; round++) {
      clockMs += pick(rng, clockStepsMs);
      const stamp = toIsoSecond(clockMs);
      const mutationCount = Math.floor(rng() * 5);

      for (let step = 0; step < mutationCount; step++) {
        const action = Math.floor(rng() * 8);
        const existingNumbers = [...github.issues.keys()];
        if (action === 0 && existingNumbers.length < 30) {
          const created = nextIssue++;
          github.upsertIssue(created, { createdAt: stamp, updatedAt: stamp, pullRequest: rng() < 0.25 });
        } else if (existingNumbers.length > 0) {
          const target = pick(rng, existingNumbers);
          const issueRecord = github.issues.get(target)!;
          if (action === 1) {
            github.addLabel(target, pick(rng, allLabels), pick(rng, actors), stamp);
          } else if (action === 2) {
            github.removeLabel(target, pick(rng, allLabels), pick(rng, actors), stamp);
          } else if (action === 3) {
            github.assignUser(target, pick(rng, allAssignees), pick(rng, actors), stamp);
          } else if (action === 4) {
            github.unassignUser(target, pick(rng, allAssignees), pick(rng, actors), stamp);
          } else if (action === 5) {
            const body = rng() < 0.25 ? `status\n\n${marker("run-1:pr")}` : `reply ${round}-${step}`;
            github.addComment(target, body, pick(rng, actors), stamp);
          } else if (action === 6) {
            issueRecord.state = issueRecord.state === "open" ? "closed" : "open";
            issueRecord.updatedAt = stamp;
          } else {
            // Same-second double mutation (remove + re-add label in one second)
            const chosenLabel = pick(rng, allLabels);
            github.removeLabel(target, chosenLabel, pick(rng, actors), stamp);
            github.addLabel(target, chosenLabel, pick(rng, actors), stamp);
          }
        }
      }

      optLogs.warnings.length = 0;
      legacyLogs.warnings.length = 0;

      const beforeOpt = github.recordedPaths.length;
      const optResult = await optimized.poll();
      optimizedRequests += github.recordedPaths.length - beforeOpt;

      const beforeLegacy = github.recordedPaths.length;
      const legacyResult = await legacy.poll();
      legacyRequests += github.recordedPaths.length - beforeLegacy;

      if (JSON.stringify(optResult) !== JSON.stringify(legacyResult)) {
        mismatches.push(`round ${round} tickets differed`);
      }
      if (JSON.stringify(optLogs.warnings) !== JSON.stringify(legacyLogs.warnings)) {
        mismatches.push(`round ${round} warnings differed`);
      }
    }

    expect(mismatches).toEqual([]);
    expect(optimizedRequests).toBeLessThan(legacyRequests);
  });

  test("requirement 1: same-second second event is never hidden despite identical updated_at", async () => {
    const repo = "acme/api";
    const github = new SimulatedGitHub(repo);
    const sameSecond = "2026-12-26T10:00:00Z";
    github.upsertIssue(1, { createdAt: sameSecond, updatedAt: sameSecond });
    // First event in second 10:00:00Z: labeled by a bot (does not match).
    github.addLabel(1, "go", { login: "triage[bot]", type: "Bot" }, sameSecond);

    let clockMs = Date.parse("2026-12-26T10:00:00.300Z");
    const intake = new GitHubIntake(
      github,
      repo,
      [{ name: "auto", event: "issue_labeled", assignees: [], labels: ["go"], authors: [] }],
      { now: () => new Date(clockMs), optimize: true },
    );

    const firstPoll = await intake.poll();
    // Second event in the EXACT same second (10:00:00Z): human unlabels and relabels.
    github.removeLabel(1, "go", { login: "alice", type: "User" }, sameSecond);
    github.addLabel(1, "go", { login: "alice", type: "User" }, sameSecond);
    clockMs = Date.parse("2026-12-26T10:00:20Z");
    const secondPoll = await intake.poll();

    expect(firstPoll).toEqual([]);
    expect(secondPoll.map(([name, ticket]) => [name, ticket.number, ticket.assigned_at])).toEqual([
      ["auto", 1, sameSecond],
    ]);
  });

  test("requirement 1: unbumped updated_at is caught immediately on label/assignee change and within TTL on no-op set change", async () => {
    const repo = "acme/api";
    const github = new SimulatedGitHub(repo);
    const oldStamp = "2026-12-26T08:00:00Z";
    github.upsertIssue(1, { createdAt: oldStamp, updatedAt: oldStamp });
    github.addLabel(1, "go", { login: "alice", type: "User" }, oldStamp);

    let clockMs = Date.parse("2026-12-26T10:00:00Z");
    const intake = new GitHubIntake(
      github,
      repo,
      [{ name: "auto", event: "issue_labeled", assignees: [], labels: ["go"], authors: [] }],
      { now: () => new Date(clockMs), optimize: true },
    );

    const pollOne = await intake.poll();
    // Mutation 1: another label added WITHOUT bumping updated_at -> fingerprint changes -> caught on very next poll.
    github.addLabel(1, "extra", { login: "alice", type: "User" }, "2026-12-26T10:00:10Z", false);
    github.removeLabel(1, "go", { login: "alice", type: "User" }, "2026-12-26T10:00:11Z", false);
    github.addLabel(1, "go", { login: "alice", type: "User" }, "2026-12-26T10:00:12Z", false);
    clockMs += 20_000;
    const pollTwo = await intake.poll();

    // Advance past settle window so pollThree settles the entry, then mutate timeline WITHOUT changing updated_at OR final label set.
    clockMs += TIMELINE_SETTLE_MS + 5000;
    await intake.poll();
    github.removeLabel(1, "go", { login: "alice", type: "User" }, "2026-12-26T10:02:00Z", false);
    github.addLabel(1, "go", { login: "alice", type: "User" }, "2026-12-26T10:02:01Z", false);
    clockMs += TIMELINE_MAX_TTL_MS + 1000;
    const pollAfterTtl = await intake.poll();

    expect(pollOne[0]?.[1].assigned_at).toBe(oldStamp);
    expect(pollTwo[0]?.[1].assigned_at).toBe("2026-12-26T10:00:12Z");
    expect(pollAfterTtl[0]?.[1].assigned_at).toBe("2026-12-26T10:02:01Z");
  });

  test.each<{ name: string; stale: (events: Array<TimelineEvent>) => Array<TimelineEvent> }>([
    { name: "fewer events", stale: (events) => events.slice(0, 1) },
    { name: "as many events", stale: (events) => [events[0]!, { ...events[1]!, id: 999, event: "unlabeled" }] },
  ])(
    "requirement 1: a timeline reply that misses a remembered event ($name) is not used, and is read again on the next poll",
    async ({ stale }) => {
      const repo = "acme/api";
      const github = new SimulatedGitHub(repo);
      const firstStamp = "2026-12-26T07:00:00Z";
      const secondStamp = "2026-12-26T08:00:00Z";
      github.upsertIssue(1, { createdAt: firstStamp, updatedAt: firstStamp });
      github.addLabel(1, "go", { login: "alice", type: "User" }, firstStamp);
      github.addLabel(1, "go", { login: "alice", type: "User" }, secondStamp);

      let clockMs = Date.parse("2026-12-26T10:00:00Z");
      const intake = new GitHubIntake(
        github,
        repo,
        [{ name: "auto", event: "issue_labeled", assignees: [], labels: ["go"], authors: [] }],
        { now: () => new Date(clockMs), optimize: true },
      );
      const assignedAt = async () => (await intake.poll())[0]?.[1].assigned_at;
      const timelineReads = () => github.recordedPaths.filter((path) => path.endsWith("/issues/1/events")).length;

      expect(await assignedAt()).toBe(secondStamp);

      // The recheck gets a reply from a replica that has not seen the second event yet.
      const issue = github.issues.get(1)!;
      const current = issue.events;
      issue.events = stale(current);
      clockMs += TIMELINE_MAX_TTL_MS + 1000;
      expect(await assignedAt()).toBe(secondStamp);
      expect(timelineReads()).toBe(2);

      // The replica catches up, with one more event: the next poll reads it without waiting for the TTL.
      const thirdStamp = "2026-12-26T10:05:00Z";
      issue.events = [...current, { ...current[1]!, id: 1000, created_at: thirdStamp }];
      clockMs += 20_000;
      expect(await assignedAt()).toBe(thirdStamp);
      expect(timelineReads()).toBe(3);
    },
  );

  test("the optimization is off unless the caller asks for it", async () => {
    const github = new SimulatedGitHub("acme/api");
    const stamp = "2026-12-26T08:00:00Z";
    github.upsertIssue(1, { createdAt: stamp, updatedAt: stamp });
    github.addLabel(1, "go", { login: "alice", type: "User" }, stamp);
    const intake = new GitHubIntake(
      github,
      "acme/api",
      [{ name: "auto", event: "issue_labeled", assignees: [], labels: ["go"], authors: [] }],
      { now: () => new Date("2026-12-26T10:00:00Z") },
    );
    await intake.poll();
    await intake.poll();
    expect(github.recordedPaths.filter((path) => path.endsWith("/issues/1/events"))).toHaveLength(2);
  });

  test("requirement 2: issue changing mid-poll between two requests is picked up by the next poll at the latest", async () => {
    const repo = "acme/api";
    const github = new SimulatedGitHub(repo);
    const initialStamp = "2026-12-26T08:00:00Z";
    const midPollStamp = "2026-12-26T10:00:05Z";
    github.upsertIssue(1, { createdAt: initialStamp, updatedAt: initialStamp });
    github.addLabel(1, "go", { login: "alice", type: "User" }, initialStamp);
    github.upsertIssue(2, { createdAt: initialStamp, updatedAt: initialStamp });
    github.addLabel(2, "go", { login: "alice", type: "User" }, initialStamp);

    let clockMs = Date.parse("2026-12-26T10:00:00Z");
    const intake = new GitHubIntake(
      github,
      repo,
      [{ name: "auto", event: "issue_labeled", assignees: [], labels: ["go"], authors: [] }],
      { now: () => new Date(clockMs), optimize: true },
    );

    // Warm the cache on poll 1.
    await intake.poll();

    // During poll 2, mutate issue #1 right after the open-issue listing returns (before poll 2 finishes).
    let injected = false;
    github.onRequest = (_method, path) => {
      if (!injected && path === `/repos/${repo}/issues`) {
        injected = true;
        github.removeLabel(1, "go", { login: "alice", type: "User" }, midPollStamp);
        github.addLabel(1, "go", { login: "alice", type: "User" }, midPollStamp);
      }
    };
    clockMs += 20_000;
    await intake.poll();

    github.onRequest = undefined;
    clockMs += 20_000;
    const pollThree = await intake.poll();

    expect(pollThree.find(([, ticket]) => ticket.number === 1)?.[1].assigned_at).toBe(midPollStamp);
  });

  test("requirement 3: bounded memory, eviction on unmatch, rename safety, shared triggers, and restart", async () => {
    const repo = "acme/old-repo";
    const github = new SimulatedGitHub(repo, 777);
    const oldStamp = "2026-12-26T08:00:00Z";
    for (let num = 1; num <= MAX_TIMELINE_CACHE + 50; num++) {
      const label = num <= 600 ? "alpha" : "beta";
      github.upsertIssue(num, { createdAt: oldStamp, updatedAt: oldStamp });
      github.addLabel(num, label, { login: "alice", type: "User" }, oldStamp);
    }

    const clock = new Date("2026-12-26T10:00:00Z");
    const boundedIntake = new GitHubIntake(
      github,
      repo,
      [{ name: "two-labels", event: "issue_labeled", assignees: [], labels: ["alpha", "beta"], authors: [] }],
      { now: () => clock, optimize: true },
    );
    await boundedIntake.poll();
    const peakCached = boundedIntake.rememberedTimelineCount();

    // Close every issue -> remembered timelines drop to 0.
    for (const record of github.issues.values()) {
      record.state = "closed";
    }
    await boundedIntake.poll();
    const afterAllClosed = boundedIntake.rememberedTimelineCount();

    // Reopen 1 issue shared by two triggers (`issue_labeled` + `issue_assigned`) and test rename + restart.
    const shared = github.issues.get(1)!;
    shared.state = "open";
    github.assignUser(1, "dev", { login: "alice", type: "User" }, oldStamp);

    const sharedTriggers: Array<EventTrigger> = [
      { name: "bot-only-label", event: "issue_labeled", assignees: [], labels: ["alpha"], authors: ["some[bot]"] },
      { name: "assigned", event: "issue_assigned", assignees: ["dev"], labels: ["alpha"], authors: [] },
    ];
    const sharedIntake = new GitHubIntake(github, repo, sharedTriggers, { now: () => clock, optimize: true });
    await sharedIntake.repository(null);

    const beforeSharedFirst = github.recordedPaths.length;
    const sharedFirst = await sharedIntake.poll();
    const firstTimelineCalls = github.recordedPaths
      .slice(beforeSharedFirst)
      .filter((path) => path.endsWith("/events")).length;

    const beforeSharedRepeat = github.recordedPaths.length;
    const sharedRepeat = await sharedIntake.poll();
    const repeatTimelineCalls = github.recordedPaths
      .slice(beforeSharedRepeat)
      .filter((path) => path.endsWith("/events")).length;

    // Rename repository (same repoId 777) -> tickets carry the new repo name.
    github.repoName = "acme/new-repo";
    await sharedIntake.repository(777);
    const afterRename = await sharedIntake.poll();

    // Different repository taking over (different repoId 888) -> cache is cleared so stale data is never served.
    github.repoId = 888;
    github.repoName = "acme/other-repo";
    await sharedIntake.repository(888);
    const afterDifferentRepoCount = sharedIntake.rememberedTimelineCount();

    // Restart (fresh GitHubIntake): costs one slow poll, then repeat poll makes 0 timeline calls.
    const restartedIntake = new GitHubIntake(github, github.repoName, sharedTriggers, {
      now: () => clock,
      optimize: true,
    });
    const beforeRestartOne = github.recordedPaths.length;
    await restartedIntake.poll();
    const restartPollOneEvents = github.recordedPaths
      .slice(beforeRestartOne)
      .filter((path) => path.endsWith("/events")).length;
    const beforeRestartTwo = github.recordedPaths.length;
    await restartedIntake.poll();
    const restartPollTwoEvents = github.recordedPaths
      .slice(beforeRestartTwo)
      .filter((path) => path.endsWith("/events")).length;

    expect(peakCached).toBe(MAX_TIMELINE_CACHE);
    expect(afterAllClosed).toBe(0);
    expect(firstTimelineCalls).toBe(1);
    expect(repeatTimelineCalls).toBe(0);
    expect(sharedFirst.map(([name, ticket]) => [name, ticket.ref])).toEqual([["assigned", "acme/old-repo#1"]]);
    expect(sharedRepeat.map(([name, ticket]) => [name, ticket.ref])).toEqual([["assigned", "acme/old-repo#1"]]);
    expect(afterRename.map(([name, ticket]) => [name, ticket.ref])).toEqual([["assigned", "acme/new-repo#1"]]);
    expect(afterDifferentRepoCount).toBe(0);
    expect(restartPollOneEvents).toBe(1);
    expect(restartPollTwoEvents).toBe(0);
  });

  test("requirement 4: timeline cap warning persists on cache hits and comment listing cap falls back to per-issue reads", async () => {
    const repo = "acme/api";
    const github = new SimulatedGitHub(repo);
    const oldStamp = "2026-12-26T08:00:00Z";
    const recentStamp = "2026-12-26T09:50:00Z";

    // Create 1,005 issues updated recently so a comment listing capped at POLL_ROW_CAP (1000) drops the oldest 5.
    for (let num = 1; num <= POLL_ROW_CAP + 5; num++) {
      const updated = toIsoSecond(Date.parse(recentStamp) + num * 1000);
      github.upsertIssue(num, { createdAt: oldStamp, updatedAt: updated });
    }
    // Issue #1 has the earliest updated_at among the 1,005 issues, so sort=updated desc cuts it past POLL_ROW_CAP.
    github.addComment(1, "need help", { login: "alice", type: "User" }, recentStamp, false);
    github.addComment(POLL_ROW_CAP + 5, "also need help", { login: "alice", type: "User" }, recentStamp, false);

    const clock = new Date("2026-12-26T10:30:00Z");
    const commentIntake = new GitHubIntake(
      github,
      repo,
      [{ name: "on-comment", event: "issue_comment", assignees: [], labels: [], authors: [] }],
      { now: () => clock, optimize: true },
    );
    const commentMatches = await commentIntake.poll();

    // Timeline cap warning: issue with POLL_ROW_CAP events warns on BOTH cold poll and cached repeat poll.
    const capGithub = new SimulatedGitHub(repo);
    const deepEvents: Array<TimelineEvent> = Array.from({ length: POLL_ROW_CAP }, () => ({
      event: "labeled",
      label: { name: "go" },
      actor: { login: "alice", type: "User" },
      created_at: oldStamp,
    }));
    capGithub.upsertIssue(1, { createdAt: oldStamp, updatedAt: oldStamp, labels: ["go"], events: deepEvents });
    const logs = captureLogger();
    const capIntake = new GitHubIntake(
      capGithub,
      repo,
      [{ name: "deep", event: "issue_labeled", assignees: [], labels: ["go"], authors: [] }],
      { now: () => clock, log: logs.logger, optimize: true },
    );
    await capIntake.poll();
    await capIntake.poll();
    const timelineEventCalls = capGithub.recordedPaths.filter((path) => path.endsWith("/events")).length;

    expect(commentMatches.map(([, ticket]) => ticket.number)).toEqual([1, POLL_ROW_CAP + 5]);
    expect(github.recordedPaths).toContain(`/repos/${repo}/issues/1`);
    expect(timelineEventCalls).toBe(1);
    expect(logs.warnings.filter((message) => message.includes("deep") && message.includes("#1"))).toHaveLength(2);
  });

  test("requirement 5: failed poll leaves remembered timelines untouched and keeps concurrency bounded", async () => {
    const repo = "acme/api";
    const github = new SimulatedGitHub(repo);
    const oldStamp = "2026-12-26T08:00:00Z";
    for (let num = 1; num <= 12; num++) {
      github.upsertIssue(num, { createdAt: oldStamp, updatedAt: oldStamp });
      github.addLabel(num, "go", { login: "alice", type: "User" }, oldStamp);
    }

    const clock = new Date("2026-12-26T10:00:00Z");
    const intake = new GitHubIntake(
      github,
      repo,
      [{ name: "auto", event: "issue_labeled", assignees: [], labels: ["go"], authors: [] }],
      { now: () => clock, optimize: true },
    );

    // Measure peak in-flight concurrency and fail mid-poll on issue #5 with a 403 rate limit.
    let inFlight = 0;
    let peakInFlight = 0;
    github.onRequest = async (_method, path) => {
      if (!path.endsWith("/events")) return;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 15);
      });
      inFlight -= 1;
      if (path.endsWith("/issues/5/events")) {
        throw new GitHubError("rate limit exceeded", 403, '{"message":"API rate limit exceeded"}');
      }
    };

    let firstError: unknown;
    try {
      await intake.poll();
    } catch (error) {
      firstError = error;
    }
    const cachedAfterColdFailure = intake.rememberedTimelineCount();

    // Now succeed cleanly, then fail on a subsequent poll (dropped connection) and verify warm cache stays intact.
    github.onRequest = undefined;
    const healthyResult = await intake.poll();
    const cachedAfterHealthy = intake.rememberedTimelineCount();

    // Change issue #5 updated_at so it must fetch again, and drop its connection.
    github.addLabel(5, "extra", { login: "alice", type: "User" }, "2026-12-26T10:00:10Z");
    github.onRequest = (_method, path) => {
      if (path.endsWith("/issues/5/events")) throw new GitHubError("GET /events: TypeError");
    };
    let secondError: unknown;
    try {
      await intake.poll();
    } catch (error) {
      secondError = error;
    }
    const cachedAfterWarmFailure = intake.rememberedTimelineCount();

    expect(firstError).toBeInstanceOf(GitHubError);
    expect(peakInFlight).toBeLessThanOrEqual(POLL_CONCURRENCY);
    expect(cachedAfterColdFailure).toBe(0);
    expect(healthyResult).toHaveLength(12);
    expect(cachedAfterHealthy).toBe(12);
    expect(secondError).toBeInstanceOf(GitHubError);
    expect(cachedAfterWarmFailure).toBe(12);
  });
});

describe("GitHubIntake.poll comment times", () => {
  test.each([false, true])("orders comments by time, not by their text (optimize: %s)", async (optimize) => {
    const repo = "example-org/example-repo";
    const github = new SimulatedGitHub(repo);
    github.upsertIssue(1, { createdAt: "2026-12-26T08:00:00Z", updatedAt: "2026-12-26T08:00:00Z" });
    // As text "…10:00:00Z" sorts after "…10:00:00.500Z", although it is the earlier time.
    github.addComment(1, "first", { login: "alice", type: "User" }, "2026-12-26T10:00:00Z");
    github.addComment(1, "second", { login: "alice", type: "User" }, "2026-12-26T10:00:00.500Z");
    const intake = new GitHubIntake(
      github,
      repo,
      [{ name: "on-comment", event: "issue_comment", assignees: [], labels: [], authors: [] }],
      { now: () => new Date("2026-12-26T11:00:00Z"), optimize },
    );

    const matched = await intake.poll();

    expect(matched.map(([, ticket]) => ticket.assigned_at)).toEqual(["2026-12-26T10:00:00.500Z"]);
  });
});
