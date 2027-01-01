/** GitHub REST client and the GitHub IntakeAdapter. */
import { CommentRejectedError, footerKey, marker, markerKey } from "./intake.js";
import type { IntakeAdapter, RepositoryIdentity, Ticket } from "./intake.js";

import type { FiledIssue, IncidentIssue, IncidentResolution, IncidentTracker } from "../ctx.js";
import type { TokenSource } from "../github-app.js";
import { getLogger } from "../log.js";
import type { Logger } from "../log.js";

const API = "https://api.github.com";
const requestLog = getLogger("factory.github");

/** How far before its first attempt a comment's reconciliation reads: GitHub's clock and ours may differ. */
const CLOCK_MARGIN_MS = 60_000;

/** The most characters GitHub accepts in an issue comment. */
const COMMENT_LIMIT = 65_536;

/** The comment `body` and its footer, cut to GitHub's limit with a note saying so; the footer stays last. */
function boundedComment(body: string, footer: string): string {
  const whole = `${body}\n\n${footer}`;
  if (whole.length <= COMMENT_LIMIT) return whole;
  const note = `\n\n_(The comment was cut: it was ${whole.length} characters, over GitHub's limit of ${COMMENT_LIMIT}.)_`;
  const kept = body.slice(0, COMMENT_LIMIT - note.length - footer.length - 2);
  // A cut between the halves of a surrogate pair would leave half a character.
  return `${kept.replace(/[\uD800-\uDBFF]$/, "")}${note}\n\n${footer}`;
}

/** The answers to a comment that retrying cannot change. Any other, a 401 or a 403 among them, may pass: the token is read again on each attempt. */
const REFUSED_FOR_GOOD = new Set([400, 404, 410, 413, 422]);

/** GitHub throttles with a 422 as well as a 403 or a 429; the response's message says so. */
const THROTTLE = /secondary rate limit|rate limit exceeded|abuse detection/i;

/** The `message` of a GitHub error response, else the whole text: a quoted value in `errors` is not GitHub speaking. */
function responseMessage(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string")
      return parsed.message;
  } catch {
    // Not JSON: GitHub's text is the message.
  }
  return text;
}

/** An answer that retrying the same request cannot change: a refusal of the request itself, not of the moment or the credentials. */
function refusedForGood(error: unknown): error is GitHubError {
  return (
    error instanceof GitHubError &&
    error.status !== undefined &&
    REFUSED_FOR_GOOD.has(error.status) &&
    !(error.status === 422 && THROTTLE.test(responseMessage(error.body)))
  );
}

/** The reconciliation read of a retried write failed: the write's outcome is unknown, so it says nothing about the write. */
class LookupFailed extends Error {
  override name = "LookupFailed";
}

export class GitHubError extends Error {
  override name = "GitHubError";
  /** The HTTP status, when the error is an unexpected response; `body` is the whole response text. */
  constructor(
    message: string,
    readonly status?: number,
    readonly body = "",
  ) {
    super(message);
  }
}

export type Params = Record<string, string | number>;

export interface RequestOptions {
  params?: Params;
  json?: unknown;
  /**
   * For a write whose failure can be ambiguous (the server may have applied it before the answer was lost): asked before each
   * retry, it returns the response of the write when it did land, so the retry does not apply it twice.
   */
  landed?: () => Promise<GitHubResponse | undefined>;
}

/** What the intake needs from GitHub. Tests pass a fake; `GitHub` is the real client. */
export interface GitHubApi {
  paged(path: string, params?: Params, limit?: number): Promise<Array<any>>;
  json(method: string, path: string, opts?: RequestOptions & { ok?: ReadonlyArray<number> }): Promise<any>;
  /** The body of a GET that answers plain text, such as a job's log. */
  text(path: string, params?: Params): Promise<string>;
}

export interface GitHubResponse {
  status: number;
  text: string;
}

export interface GitHubOptions {
  /** api.github.com, or a fake in tests. */
  apiUrl?: string;
  timeout?: number; // seconds
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Python's s[:n] counts code points. */
function head(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

/** Minimal GitHub REST client. The token never appears in logs or errors. */
export class GitHub implements GitHubApi {
  readonly #token: TokenSource;
  readonly #headers: Record<string, string>;
  readonly #apiUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(token: TokenSource, opts: GitHubOptions = {}) {
    this.#token = token;
    this.#headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "factory-orchestrator",
    };
    this.#apiUrl = opts.apiUrl ?? API;
    this.#timeoutMs = (opts.timeout ?? 30) * 1000;
    this.#fetch = opts.fetch ?? fetch;
    this.#sleep =
      opts.sleep ??
      ((ms) =>
        new Promise((r) => {
          setTimeout(r, ms);
        }));
  }

  async #once(method: string, path: string, opts: RequestOptions): Promise<GitHubResponse> {
    const url = new URL(this.#apiUrl + path);
    for (const [k, v] of Object.entries(opts.params ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { ...this.#headers, Authorization: `Bearer ${await this.#token()}` };
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    const r = await this.#fetch(url, { method, headers, body, signal: AbortSignal.timeout(this.#timeoutMs) });
    return { status: r.status, text: await r.text() };
  }

  async request(method: string, path: string, opts: RequestOptions = {}): Promise<GitHubResponse> {
    let r: GitHubResponse | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const done = attempt > 0 ? await opts.landed?.() : undefined;
      if (done) return done;
      try {
        r = await this.#once(method, path, opts);
      } catch (error) {
        if (attempt === 3) {
          // The last attempt may have landed too: look for it before failing, as a retry would.
          const landed = await opts.landed?.();
          if (landed) return landed;
          throw new GitHubError(`${method} ${path}: ${error instanceof Error ? error.name : "Error"}`);
        }
        requestLog.warning(
          `retrying ${method} ${path} after attempt ${attempt + 1} failed with ${error instanceof Error ? error.name : "Error"}`,
        );
        await this.#sleep(2 ** attempt * 1000);
        continue;
      }
      if (
        r.status === 502 ||
        r.status === 503 ||
        r.status === 504 ||
        (r.status === 403 && r.text.toLowerCase().includes("rate limit"))
      ) {
        requestLog.warning(`retrying ${method} ${path} after attempt ${attempt + 1} returned HTTP ${r.status}`);
        await this.#sleep(2 ** attempt * 5 * 1000);
        continue;
      }
      return r;
    }
    return (await opts.landed?.()) ?? r!;
  }

  async json(method: string, path: string, opts: RequestOptions & { ok?: ReadonlyArray<number> } = {}): Promise<any> {
    const ok = opts.ok ?? [200, 201];
    const r = await this.request(method, path, opts);
    if (!ok.includes(r.status)) {
      throw new GitHubError(`${method} ${path}: HTTP ${r.status}: ${head(r.text, 300)}`, r.status, r.text);
    }
    return r.text.length > 0 ? JSON.parse(r.text) : null;
  }

  async text(path: string, params?: Params): Promise<string> {
    const r = await this.request("GET", path, { params });
    if (r.status !== 200) throw new GitHubError(`GET ${path}: HTTP ${r.status}: ${head(r.text, 300)}`, r.status);
    return r.text;
  }

  async paged(path: string, params?: Params, limit = 1000): Promise<Array<any>> {
    const out: Array<any> = [];
    let page = 1;
    while (out.length < limit) {
      const items = await this.json("GET", path, { params: { ...params, per_page: 100, page } });
      out.push(...items);
      if (items.length < 100) break;
      page += 1;
    }
    return out;
  }
}

export function splitRef(ref: string): [string, number] {
  const i = ref.lastIndexOf("#");
  if (i < 0) throw new Error(`invalid ref ${JSON.stringify(ref)}: expected 'owner/repo#number'`);
  const num = ref.slice(i + 1).trim();
  if (!/^[+-]?\d+$/.test(num)) throw new Error(`invalid ref ${JSON.stringify(ref)}: expected 'owner/repo#number'`);
  return [ref.slice(0, i), Number(num)];
}

export interface TimelineEvent {
  /** GitHub's id of the event. */
  id?: number;
  event?: string;
  label?: { name?: string | null } | null;
  assignee?: { login?: string | null } | null;
  actor?: { type?: string | null; login?: string | null } | null;
  created_at?: string | null;
}

/** The filters a timeline is matched against. Each list is empty when its filter is absent. */
export interface EventMatch {
  assignees: ReadonlySet<string>;
  labels: ReadonlySet<string>;
  authors: ReadonlySet<string>;
  exclude: { assignees: ReadonlySet<string>; labels: ReadonlySet<string>; authors: ReadonlySet<string> };
  /** A bot's assignment or labeling matches too (`skip_bots: none`). Absent: only a person's does. */
  bots?: boolean;
}

const NONE: ReadonlySet<string> = new Set();

const loginOf = (login: string | null | undefined): string => (login ?? "").toLowerCase();

/**
 * When the latest assignment that meets the issue_assigned trigger happened (its event's created_at), or null. `authors`
 * (when not empty) are the logins that may have made the assignment. The issue must carry a label in `labels` at the end
 * of the timeline, whichever came first. An absent inclusion list is a wildcard.
 */
export function lastAssignment(events: ReadonlyArray<TimelineEvent>, match: EventMatch): string | null {
  const standing = new Map<string, string>();
  const present = new Set<string>();
  for (const ev of events) {
    const kind = ev.event;
    const name = ev.label?.name;
    if (kind === "labeled" && name) {
      present.add(name);
    } else if (kind === "unlabeled" && name) {
      present.delete(name);
    } else if (kind === "unassigned") {
      standing.delete(loginOf(ev.assignee?.login));
    } else if (kind === "assigned") {
      // An assignment triggers a run only when the assignee is targeted and a human in `authors` performed it.
      const assignee = ev.assignee?.login;
      if (
        assignee !== null &&
        assignee !== undefined &&
        assigneeAllowed(match, assignee) &&
        byAllowedActor(ev, match)
      ) {
        standing.set(loginOf(assignee), ev.created_at ?? "");
      }
    }
  }
  const labeled = [...present].some((label) => match.labels.has(label));
  if (match.labels.size > 0 && !labeled) return null;
  return [...standing.values()].sort().at(-1) ?? null;
}

function assigneeAllowed(match: EventMatch, assignee: string): boolean {
  const login = loginOf(assignee);
  const listed = match.assignees.has(login) || match.assignees.size === 0;
  return listed && !match.exclude.assignees.has(login);
}

/**
 * The event was made by a person (or by any actor, when the trigger accepts bots), by one of `authors` when that is not
 * empty, and by none of the excluded.
 */
function byAllowedActor(ev: TimelineEvent, match: EventMatch): boolean {
  const login = loginOf(ev.actor?.login);
  return (
    (match.bots === true || ev.actor?.type !== "Bot") &&
    (match.authors.size === 0 || match.authors.has(login)) &&
    !match.exclude.authors.has(login)
  );
}

/**
 * When the latest labeling that meets the issue_labeled trigger happened (its event's created_at), or null: a label in
 * `labels` that a person (one of `authors`, when not empty) added and that the issue still carries. A trigger without
 * labels to list accepts any label that is not excluded.
 */
export function lastLabeling(events: ReadonlyArray<TimelineEvent>, match: EventMatch): string | null {
  const at = new Map<string, string>();
  for (const ev of events) {
    const name = ev.label?.name;
    if (!name) continue;
    const wanted = match.labels.size === 0 ? !match.exclude.labels.has(name) : match.labels.has(name);
    if (!wanted) continue;
    if (ev.event === "labeled" && byAllowedActor(ev, match)) at.set(name, ev.created_at ?? "");
    else if (ev.event === "unlabeled") at.delete(name);
  }
  return [...at.values()].sort().at(-1) ?? null;
}

/** An issue_assigned trigger: automation name, assignees, labels and (optionally) the people who may assign. */
export interface TriggerExclusions {
  assignees: ReadonlyArray<string>;
  labels: ReadonlyArray<string>;
  authors: ReadonlyArray<string>;
}

/** A GitHub trigger with case-insensitive logins and optional inclusion and exclusion filters. */
export interface EventTrigger {
  name: string;
  event: "issue_assigned" | "issue_labeled" | "issue_comment" | "pr_comment";
  assignees: ReadonlyArray<string>;
  labels: ReadonlyArray<string>;
  authors: ReadonlyArray<string>;
  exclude?: TriggerExclusions;
  /** Warp's `skip_bots`: `all` (the default) ignores what bots did; `none` lets a bot's assignment or labeling match. */
  skipBots?: "all" | "none";
}

export interface GitHubIntakeOptions {
  /** The clock the comment lookback reads (default: the system clock). */
  now?: () => Date;
  /** Where a listing or timeline that reached POLL_ROW_CAP is reported (default: the "github-intake" logger). */
  log?: Logger;
  /**
   * Reuse unchanged issue timelines (bounded in memory with a bounded recheck TTL) and batch comment issue lookups
   * into one listing. Off unless the caller asks for it; `cmdServe` does so when `FACTORY_INTAKE_OPTIMIZE=1`.
   */
  optimize?: boolean;
}

/**
 * The most rows one listing or timeline read returns (GitHub pages hold 100). Past it a poll sees only the oldest rows,
 * so a read that reaches it is logged.
 */
export const POLL_ROW_CAP = 1000;

/** The most issue timelines remembered in memory by one GitHubIntake instance. */
export const MAX_TIMELINE_CACHE = 1000;

/**
 * Minimum age of an issue's `updated_at` (and latest timeline event) relative to the poll clock before its timeline
 * is trusted across polls: covers GitHub's 1-second timestamp resolution and up to CLOCK_MARGIN_MS of clock skew.
 */
export const TIMELINE_SETTLE_MS = CLOCK_MARGIN_MS;

/**
 * Deterministic staggered recheck bounds for cached timelines. GitHub's REST documentation does not formally guarantee
 * that every labeled/unlabeled/assigned/unassigned event advances `updated_at`; re-reading each remembered timeline
 * within [TIMELINE_MIN_TTL_MS, TIMELINE_MAX_TTL_MS] bounds the worst-case detection delay to 5 minutes (+ 1 poll
 * interval) while spreading revalidations across polls.
 */
export const TIMELINE_MIN_TTL_MS = 180_000;
export const TIMELINE_MAX_TTL_MS = 300_000;

/** Maximum concurrent per-issue requests during cold polls, cache misses, or comment-listing fallbacks. */
export const POLL_CONCURRENCY = 4;

/** How far back a comment still starts a run: comments are events, not state, so only recent ones count. */
const COMMENT_LOOKBACK_MS = 24 * 3_600_000;

const RELEVANT_TIMELINE_EVENTS = new Set(["labeled", "unlabeled", "assigned", "unassigned"]);

interface CachedTimeline {
  events: ReadonlyArray<TimelineEvent>;
  capped: boolean;
  fingerprint: string;
  recheckAtMs: number;
  settled: boolean;
}

interface PollState {
  pollStartMs: number;
  since: string;
  priorTimelines: ReadonlyMap<number, CachedTimeline>;
  stagedTimelines: Map<number, CachedTimeline>;
  searchCache: Map<string, Array<any>>;
  commentListing: Array<any> | null;
  commentIssues: { sinceMs: number; byNumber: Map<number, any> } | null;
}

/** Keep only the events and fields `lastAssignment` and `lastLabeling` read, bounding per-issue cache memory. */
function compactTimeline(events: ReadonlyArray<TimelineEvent>): Array<TimelineEvent> {
  return events.flatMap((ev) =>
    ev.event !== undefined && RELEVANT_TIMELINE_EVENTS.has(ev.event)
      ? [
          {
            id: ev.id,
            event: ev.event,
            ...(ev.label ? { label: { name: ev.label.name ?? null } } : {}),
            ...(ev.assignee ? { assignee: { login: ev.assignee.login ?? null } } : {}),
            ...(ev.actor ? { actor: { type: ev.actor.type ?? null, login: ev.actor.login ?? null } } : {}),
            ...(ev.created_at !== undefined ? { created_at: ev.created_at } : {}),
          },
        ]
      : [],
  );
}

/** Canonical state fingerprint of an issue from the listing response, or null when `updated_at` is absent/invalid. */
function issueFingerprint(issue: any): { fingerprint: string; updatedAtMs: number } | null {
  if (typeof issue?.updated_at !== "string" || issue.updated_at.length === 0) return null;
  const updatedAtMs = Date.parse(issue.updated_at);
  if (!Number.isFinite(updatedAtMs)) return null;
  const labels = (issue.labels ?? []).map((lbl: any) => String(lbl?.name ?? "")).sort();
  const assignees = (issue.assignees ?? []).map((assignee: any) => loginOf(assignee?.login)).sort();
  return {
    fingerprint: JSON.stringify([issue.updated_at, labels, assignees]),
    updatedAtMs,
  };
}

/** Latest valid `created_at` timestamp in a timeline, or -Infinity when none is parseable. */
function latestEventTimestampMs(events: ReadonlyArray<TimelineEvent>): number {
  return events.reduce((latest, ev) => {
    const parsed = typeof ev.created_at === "string" ? Date.parse(ev.created_at) : Number.NaN;
    return Number.isFinite(parsed) && parsed > latest ? parsed : latest;
  }, Number.NEGATIVE_INFINITY);
}

/**
 * Whether a timeline reply misses an event already remembered. An issue's events are only ever added, so such a reply
 * came from a cache or replica that lags behind.
 */
function lagsBehind(events: ReadonlyArray<TimelineEvent>, prior: ReadonlyArray<TimelineEvent>): boolean {
  const ids = new Set(events.map((ev) => ev.id));
  return prior.some((ev) => !ids.has(ev.id));
}

/** Deterministic staggered TTL in [TIMELINE_MIN_TTL_MS, TIMELINE_MAX_TTL_MS] for one issue number. */
function timelineTtlMs(issueNumber: number): number {
  const span = TIMELINE_MAX_TTL_MS - TIMELINE_MIN_TTL_MS + 1;
  const hash = Math.imul(issueNumber, 2_654_435_761) >>> 0;
  return TIMELINE_MIN_TTL_MS + (hash % span);
}

/** Keep at most `limit` remembered timelines (lowest issue numbers first, matching GitHub's oldest-first order). */
function boundedTimelines(entries: ReadonlyMap<number, CachedTimeline>, limit: number): Map<number, CachedTimeline> {
  if (entries.size <= limit) return new Map(entries);
  const kept = [...entries.keys()].sort((left, right) => left - right).slice(0, limit);
  return new Map(kept.map((issueNumber) => [issueNumber, entries.get(issueNumber)!]));
}

/**
 * Run `worker` over `items` with at most `concurrency` in-flight calls, preserving input order.
 * Stops starting new items after the first error and waits for in-flight calls to settle before rethrowing.
 */
async function mapBounded<Item, Result>(
  items: ReadonlyArray<Item>,
  concurrency: number,
  worker: (item: Item) => Promise<Result>,
): Promise<Array<Result>> {
  const results = new Array<Result>(items.length);
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const runWorker = async (): Promise<void> => {
    while (!failed) {
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex += 1;
      try {
        results[current] = await worker(items[current]!);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (failed) throw firstError;
  return results;
}

interface Filters extends EventMatch {
  name: string;
  event: "issue_assigned" | EventTrigger["event"];
}

/** The filters of a trigger: in a 0.1 trigger every login is held in lower case. */
function filtersOf(t: EventTrigger): Filters {
  const logins = (values: ReadonlyArray<string> = []): Set<string> => new Set(values.map(loginOf));
  return {
    name: t.name,
    event: t.event,
    assignees: logins(t.assignees),
    labels: new Set(t.labels),
    authors: logins(t.authors),
    exclude: {
      assignees: logins(t.exclude?.assignees),
      labels: new Set(t.exclude?.labels),
      authors: logins(t.exclude?.authors),
    },
    bots: t.skipBots === "none",
  };
}

/** `values` has none of `excluded`, and one of `included` when that is not empty. */
function holds(values: ReadonlyArray<string>, included: ReadonlySet<string>, excluded: ReadonlySet<string>): boolean {
  return (included.size === 0 || values.some((v) => included.has(v))) && !values.some((v) => excluded.has(v));
}

/** The issue has no assignee filter or is assigned to one of `assignees`, and is assigned to none of the excluded. */
function assignedTo(issue: any, t: Filters): boolean {
  return holds(
    (issue.assignees ?? []).map((a: any) => loginOf(a.login)),
    t.assignees,
    t.exclude.assignees,
  );
}

/** The issue is assigned to someone now, and to one of `assignees` when the trigger lists any. */
function assignedNow(issue: any, t: Filters): boolean {
  return (issue.assignees ?? []).length > 0 && assignedTo(issue, t);
}

/** The issue has no label filter or carries one of `labels`, and carries none of the excluded. */
function carries(issue: any, t: Filters): boolean {
  return holds(
    (issue.labels ?? []).map((l: any) => l.name),
    t.labels,
    t.exclude.labels,
  );
}

/**
 * IntakeAdapter for GitHub Issues and pull requests on one repository. Each trigger is an automation's github trigger,
 * and its filters combine with AND:
 *
 * - issue_assigned: an issue assigned to one of `assignees` (by a person, one of `authors` when given) that carries a
 *   label in `labels`. The assignment and the label may come in either order.
 * - issue_labeled: an open issue that carries a label in `labels`, which a person (one of `authors` when given) added;
 *   it is assigned to one of `assignees` when given.
 * - issue_comment / pr_comment: an open issue / pull request with a comment of the last day from a person other than the
 *   factory (one of `authors` when given); it carries a label in `labels` and is assigned to one of `assignees`, when given.
 *
 * An issue is handled by the first trigger, in the order given, that it matches. The ticket carries the time of the
 * event that matched (`assigned_at`), so a later event after a finished run starts a new one.
 */
export class GitHubIntake implements IntakeAdapter {
  private readonly triggers: Array<Filters>;
  private readonly now: () => Date;
  private readonly log: Logger;
  private readonly optimize: boolean;
  private timelines = new Map<number, CachedTimeline>();
  private timelineRepoKey: string | null = null;

  /** The repository's id, once `repository()` has read it. */
  repoId: number | null = null;

  constructor(
    readonly gh: GitHubApi,
    /** The repository's name: the one in the definition until `repository()` reads the one GitHub gives it now. */
    public repo: string,
    triggers: ReadonlyArray<EventTrigger>,
    options: GitHubIntakeOptions = {},
  ) {
    this.triggers = triggers.map(filtersOf);
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? getLogger("github-intake");
    this.optimize = options.optimize ?? false;
  }

  /** Number of issue timelines currently remembered in memory (for diagnostics and tests). */
  rememberedTimelineCount(): number {
    return this.timelines.size;
  }

  /** Identity key scoping remembered timelines to one repository. */
  private repoCacheKey(): string {
    return this.repoId !== null ? `id:${this.repoId}` : `name:${this.repo.toLowerCase()}`;
  }

  /**
   * The repository as GitHub names it now, read by its id when `pinned` has one (so a repository that took the old
   * name is not read), else by the name in the definition. Every later call of this intake uses that name.
   */
  async repository(pinned: number | null): Promise<RepositoryIdentity> {
    const found = await this.gh.json("GET", pinned === null ? `/repos/${this.repo}` : `/repositories/${pinned}`);
    this.repo = String(found.full_name);
    this.repoId = Number(found.id);
    if (this.timelineRepoKey !== null && this.timelineRepoKey !== this.repoCacheKey()) {
      this.timelines.clear();
      this.timelineRepoKey = null;
    }
    return { id: this.repoId, name: this.repo };
  }

  /** The repository GitHub says `name` is now: a renamed repository answers to its old name until another takes it. */
  async identify(name: string): Promise<RepositoryIdentity | null> {
    try {
      const found = await this.gh.json("GET", `/repos/${name}`);
      return { id: Number(found.id), name: String(found.full_name) };
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  private ticket(issue: any, comments: Array<any>): Ticket {
    return {
      source: "github",
      ref: `${this.repo}#${issue.number}`,
      repo: this.repo,
      ...(this.repoId === null ? {} : { repo_id: this.repoId }),
      number: issue.number,
      title: issue.title,
      body: issue.body || "",
      url: issue.html_url,
      author: issue.user?.login ?? "",
      labels: (issue.labels ?? []).map((lbl: any) => lbl.name),
      state: issue.state,
      created_at: issue.created_at,
      comments: comments.map((c) => ({
        id: c.id,
        author: c.user?.login ?? "",
        body: c.body || "",
        created_at: c.created_at,
        // A marker quoted inside a person's comment is not the factory's footer.
        from_factory: footerKey(c.body) !== null,
        from_bot: c.user?.type === "Bot",
        ...(c.author_association ? { author_association: String(c.author_association) } : {}),
      })),
    };
  }

  private comments(number: number): Promise<Array<any>> {
    return this.gh.paged(`/repos/${this.repo}/issues/${number}/comments`);
  }

  /**
   * (automation, ticket) for each open issue or pull request, oldest first, that a trigger matches (see the class).
   * When `optimize` is enabled, unchanged issue timelines are reused across polls (bounded in memory and rechecked
   * after a bounded TTL) and comment issue lookups are batched into one repository listing.
   */
  async poll(): Promise<Array<[string, Ticket]>> {
    const matched = new Map<number, [string, Ticket]>();
    if (!this.optimize) {
      for (const trigger of this.triggers) {
        if (trigger.event === "issue_assigned") await this.assignedLegacy(trigger, matched);
        else if (trigger.event === "issue_labeled") await this.labeledLegacy(trigger, matched);
        else await this.commentedLegacy(trigger, matched);
      }
      return [...matched.keys()].sort((a, b) => a - b).map((n) => matched.get(n)!);
    }

    const pollStartMs = this.now().getTime();
    const repoKey = this.repoCacheKey();
    const state: PollState = {
      pollStartMs,
      since: new Date(pollStartMs - COMMENT_LOOKBACK_MS).toISOString(),
      priorTimelines: this.timelineRepoKey === repoKey ? this.timelines : new Map<number, CachedTimeline>(),
      stagedTimelines: new Map<number, CachedTimeline>(),
      searchCache: new Map<string, Array<any>>(),
      commentListing: null,
      commentIssues: null,
    };

    for (const trigger of this.triggers) {
      if (trigger.event === "issue_assigned") await this.assigned(trigger, matched, state);
      else if (trigger.event === "issue_labeled") await this.labeled(trigger, matched, state);
      else await this.commented(trigger, matched, state);
    }

    // Commit remembered timelines only after the whole poll succeeds: a failed poll leaves prior state untouched,
    // and issues no longer examined in this poll are dropped from memory.
    this.timelines = boundedTimelines(state.stagedTimelines, MAX_TIMELINE_CACHE);
    this.timelineRepoKey = repoKey;
    return [...matched.keys()].sort((a, b) => a - b).map((n) => matched.get(n)!);
  }

  /** The open issues (pull requests left out) that any of `searches` finds, by number. A search with no parameters lists them all. */
  private async searched(
    trigger: Filters,
    searches: ReadonlyArray<Params>,
    keep: (issue: any) => boolean,
    searchCache?: Map<string, Array<any>>,
  ): Promise<Map<number, any>> {
    const found = new Map<number, any>();
    for (const search of searches) {
      const cacheKey = searchCache ? JSON.stringify(search) : "";
      let issues = searchCache?.get(cacheKey);
      if (issues === undefined) {
        issues = await this.gh.paged(
          `/repos/${this.repo}/issues`,
          { state: "open", ...search, sort: "created", direction: "asc" },
          POLL_ROW_CAP,
        );
        searchCache?.set(cacheKey, issues);
      }
      if (issues.length >= POLL_ROW_CAP) {
        this.log.warning(
          `trigger '${trigger.name}' on ${this.repo}: the open-issue listing (${JSON.stringify(search)}) reached its cap of ${POLL_ROW_CAP} rows; the issues after them are not examined`,
        );
      }
      for (const issue of issues) if (!("pull_request" in issue) && keep(issue)) found.set(issue.number, issue);
    }
    return found;
  }

  /**
   * The searches that find a trigger's candidate issues: one per value of the list the trigger names (`first`, else
   * `second`), which GitHub filters for us. A 0.1 trigger that names neither (a wildcard, or only exclusions) lists every
   * open issue and checks each one's timeline.
   */
  private searchesOf(first: Array<Params>, second: Array<Params>): Array<Params> {
    if (first.length > 0) return first;
    return second.length > 0 ? second : [{}];
  }

  /** The issue's timeline, oldest first, up to POLL_ROW_CAP events: a longer one is logged and read as far as it goes. */
  private async timeline(trigger: Filters, number: number): Promise<Array<TimelineEvent>> {
    const events = await this.gh.paged(`/repos/${this.repo}/issues/${number}/events`, undefined, POLL_ROW_CAP);
    if (events.length >= POLL_ROW_CAP) {
      this.warnTimelineCap(trigger, number);
    }
    return events;
  }

  private warnTimelineCap(trigger: Filters, number: number): void {
    this.log.warning(
      `trigger '${trigger.name}' on ${this.repo}#${number}: the timeline reached its cap of ${POLL_ROW_CAP} events; the events after them are not examined`,
    );
  }

  /**
   * Read an issue's compacted timeline, reusing a staged entry from this poll or a settled prior entry whose
   * fingerprint matches and whose bounded recheck TTL has not elapsed. A reply that misses one of its events never
   * replaces it: the prior events stay in use, unsettled, so the next poll reads the timeline again.
   */
  private async resolveTimeline(
    issue: any,
    state: PollState,
  ): Promise<{ events: ReadonlyArray<TimelineEvent>; capped: boolean }> {
    const number = Number(issue.number);
    const meta = issueFingerprint(issue);
    const prior = state.priorTimelines.get(number);
    if (meta !== null) {
      const staged = state.stagedTimelines.get(number);
      if (staged !== undefined && staged.fingerprint === meta.fingerprint) {
        return { events: staged.events, capped: staged.capped };
      }
      if (
        prior !== undefined &&
        prior.settled &&
        prior.fingerprint === meta.fingerprint &&
        state.pollStartMs < prior.recheckAtMs
      ) {
        state.stagedTimelines.set(number, prior);
        return { events: prior.events, capped: prior.capped };
      }
    }

    const rawEvents = await this.gh.paged(`/repos/${this.repo}/issues/${number}/events`, undefined, POLL_ROW_CAP);
    const fresh = compactTimeline(rawEvents);
    const lagging = prior !== undefined && lagsBehind(fresh, prior.events);
    const events = lagging ? prior.events : fresh;
    const capped = lagging ? prior.capped : rawEvents.length >= POLL_ROW_CAP;
    if (meta !== null) {
      const newestStampMs = Math.max(meta.updatedAtMs, latestEventTimestampMs(rawEvents));
      const settled = !lagging && state.pollStartMs - newestStampMs >= TIMELINE_SETTLE_MS;
      state.stagedTimelines.set(number, {
        events,
        capped,
        fingerprint: meta.fingerprint,
        recheckAtMs: state.pollStartMs + timelineTtlMs(number),
        settled,
      });
    }
    return { events, capped };
  }

  private async assignedLegacy(t: Filters, matched: Map<number, [string, Ticket]>): Promise<void> {
    const searches = this.searchesOf(
      [...t.assignees].sort().map((assignee) => ({ assignee })),
      [...t.labels].sort().map((label) => ({ labels: label })),
    );
    const found = await this.searched(
      t,
      searches,
      (issue) => carries(issue, t) && assignedTo(issue, { ...t, assignees: NONE }) && assignedNow(issue, t),
    );
    for (const number of [...found.keys()].sort((a, b) => a - b)) {
      if (matched.has(number)) continue;
      const events = await this.timeline(t, number);
      const assignedAt = lastAssignment(events, t);
      if (assignedAt === null) continue;
      matched.set(number, [t.name, { ...this.ticket(found.get(number), []), assigned_at: assignedAt }]);
    }
  }

  private async assigned(t: Filters, matched: Map<number, [string, Ticket]>, state: PollState): Promise<void> {
    const searches = this.searchesOf(
      [...t.assignees].sort().map((assignee) => ({ assignee })),
      [...t.labels].sort().map((label) => ({ labels: label })),
    );
    const found = await this.searched(
      t,
      searches,
      (issue) => carries(issue, t) && assignedTo(issue, { ...t, assignees: NONE }) && assignedNow(issue, t),
      state.searchCache,
    );
    const candidates = [...found.keys()].sort((a, b) => a - b).filter((number) => !matched.has(number));
    const resolved = await mapBounded(candidates, POLL_CONCURRENCY, (number) =>
      this.resolveTimeline(found.get(number), state),
    );
    candidates.forEach((number, index) => {
      const entry = resolved[index]!;
      if (entry.capped) this.warnTimelineCap(t, number);
      const assignedAt = lastAssignment(entry.events, t);
      if (assignedAt === null) return;
      matched.set(number, [t.name, { ...this.ticket(found.get(number), []), assigned_at: assignedAt }]);
    });
  }

  private async labeledLegacy(t: Filters, matched: Map<number, [string, Ticket]>): Promise<void> {
    const searches = this.searchesOf(
      [...t.labels].sort().map((label) => ({ labels: label })),
      [...t.assignees].sort().map((assignee) => ({ assignee })),
    );
    const found = await this.searched(
      t,
      searches,
      (issue) => assignedTo(issue, t) && carries(issue, { ...t, labels: NONE }),
    );
    for (const number of [...found.keys()].sort((a, b) => a - b)) {
      if (matched.has(number)) continue;
      const events = await this.timeline(t, number);
      const labeledAt = lastLabeling(events, t);
      if (labeledAt === null) continue;
      matched.set(number, [t.name, { ...this.ticket(found.get(number), []), assigned_at: labeledAt }]);
    }
  }

  private async labeled(t: Filters, matched: Map<number, [string, Ticket]>, state: PollState): Promise<void> {
    const searches = this.searchesOf(
      [...t.labels].sort().map((label) => ({ labels: label })),
      [...t.assignees].sort().map((assignee) => ({ assignee })),
    );
    const found = await this.searched(
      t,
      searches,
      (issue) => assignedTo(issue, t) && carries(issue, { ...t, labels: NONE }),
      state.searchCache,
    );
    const candidates = [...found.keys()].sort((a, b) => a - b).filter((number) => !matched.has(number));
    const resolved = await mapBounded(candidates, POLL_CONCURRENCY, (number) =>
      this.resolveTimeline(found.get(number), state),
    );
    candidates.forEach((number, index) => {
      const entry = resolved[index]!;
      if (entry.capped) this.warnTimelineCap(t, number);
      const labeledAt = lastLabeling(entry.events, t);
      if (labeledAt === null) return;
      matched.set(number, [t.name, { ...this.ticket(found.get(number), []), assigned_at: labeledAt }]);
    });
  }

  /** The comment's author matches when included and not excluded. */
  private commentAllowed(t: Filters, comment: any): boolean {
    const login = loginOf(comment.user?.login);
    if (t.exclude.authors.has(login)) return false;
    return t.authors.size === 0 || t.authors.has(login);
  }

  private async commentedLegacy(t: Filters, matched: Map<number, [string, Ticket]>): Promise<void> {
    const sinceMs = this.now().getTime() - COMMENT_LOOKBACK_MS;
    const since = new Date(sinceMs).toISOString();
    const newest = new Map<number, { at: string; ms: number }>();
    for (const c of await this.gh.paged(`/repos/${this.repo}/issues/comments`, {
      sort: "created",
      direction: "asc",
      since,
    })) {
      const createdMs = Date.parse(c.created_at);
      if (markerKey(c.body || "") !== null || createdMs < sinceMs || c.user?.type === "Bot") continue;
      if (!this.commentAllowed(t, c)) continue;
      const number = Number(/\/issues\/(\d+)$/.exec(c.issue_url ?? "")?.[1]);
      if (Number.isInteger(number) && number > 0 && createdMs > (newest.get(number)?.ms ?? -Infinity))
        newest.set(number, { at: c.created_at, ms: createdMs });
    }
    for (const number of [...newest.keys()].sort((a, b) => a - b)) {
      if (matched.has(number)) continue;
      const issue = await this.gh.json("GET", `/repos/${this.repo}/issues/${number}`);
      if (issue.state !== "open" || "pull_request" in issue !== (t.event === "pr_comment")) continue;
      if (!carries(issue, t) || !assignedTo(issue, t)) continue;
      matched.set(number, [t.name, { ...this.ticket(issue, []), assigned_at: newest.get(number)!.at }]);
    }
  }

  private async commented(t: Filters, matched: Map<number, [string, Ticket]>, state: PollState): Promise<void> {
    if (state.commentListing === null) {
      state.commentListing = await this.gh.paged(`/repos/${this.repo}/issues/comments`, {
        sort: "created",
        direction: "asc",
        since: state.since,
      });
    }
    const sinceMs = Date.parse(state.since);
    const newest = new Map<number, { at: string; ms: number }>();
    for (const c of state.commentListing) {
      const createdMs = Date.parse(c.created_at);
      if (markerKey(c.body || "") !== null || createdMs < sinceMs || c.user?.type === "Bot") continue;
      if (!this.commentAllowed(t, c)) continue;
      const number = Number(/\/issues\/(\d+)$/.exec(c.issue_url ?? "")?.[1]);
      if (Number.isInteger(number) && number > 0 && createdMs > (newest.get(number)?.ms ?? -Infinity))
        newest.set(number, { at: c.created_at, ms: createdMs });
    }
    const candidates = [...newest.keys()].sort((a, b) => a - b).filter((number) => !matched.has(number));
    if (candidates.length === 0) return;

    let issuesByNumber: Map<number, any>;
    if (candidates.length === 1 && state.commentIssues === null) {
      const singleNumber = candidates[0]!;
      const issue = await this.gh.json("GET", `/repos/${this.repo}/issues/${singleNumber}`);
      issuesByNumber = new Map([[singleNumber, issue]]);
    } else {
      const earliestMs = candidates.reduce((earliest, number) => {
        const { ms } = newest.get(number)!;
        return Number.isFinite(ms) && ms < earliest ? ms : earliest;
      }, state.pollStartMs);
      const neededSinceMs = Math.min(earliestMs, state.pollStartMs) - CLOCK_MARGIN_MS;
      if (state.commentIssues === null || state.commentIssues.sinceMs > neededSinceMs) {
        const listed = await this.gh.paged(
          `/repos/${this.repo}/issues`,
          { state: "all", since: new Date(neededSinceMs).toISOString(), sort: "updated", direction: "desc" },
          POLL_ROW_CAP,
        );
        state.commentIssues = {
          sinceMs: neededSinceMs,
          byNumber: new Map(listed.map((issue) => [issue.number, issue])),
        };
      }
      issuesByNumber = state.commentIssues.byNumber;
      const missing = candidates.filter((number) => !issuesByNumber.has(number));
      if (missing.length > 0) {
        const fetched = await mapBounded(missing, POLL_CONCURRENCY, (number) =>
          this.gh.json("GET", `/repos/${this.repo}/issues/${number}`),
        );
        missing.forEach((number, index) => {
          issuesByNumber.set(number, fetched[index]);
        });
      }
    }

    for (const number of candidates) {
      const issue = issuesByNumber.get(number);
      if (!issue || issue.state !== "open" || "pull_request" in issue !== (t.event === "pr_comment")) continue;
      if (!carries(issue, t) || !assignedTo(issue, t)) continue;
      matched.set(number, [t.name, { ...this.ticket(issue, []), assigned_at: newest.get(number)!.at }]);
    }
  }

  async get(ref: string): Promise<Ticket> {
    const [repo, number] = splitRef(ref);
    const issue = await this.gh.json("GET", `/repos/${repo}/issues/${number}`);
    return this.ticket(issue, await this.comments(number));
  }

  async comment(ref: string, key: string, body: string): Promise<string> {
    const [repo, number] = splitRef(ref);
    const path = `/repos/${repo}/issues/${number}/comments`;
    // Ours: a Bot's comment that ends with the key's footer. A person's comment that quotes or copies the marker is not.
    const ours = (comments: Array<any>) => comments.find((c) => c.user?.type === "Bot" && footerKey(c.body) === key);
    const existing = ours(await this.gh.paged(path));
    if (existing) return existing.html_url;
    // A comment that landed in this call is newer than the call: its listing reads only what changed since, so a long
    // thread's page cap does not hide it. The margin covers the difference between this clock and GitHub's.
    const since = new Date(this.now().getTime() - CLOCK_MARGIN_MS).toISOString();
    const c = await this.gh
      .json("POST", path, {
        json: { body: boundedComment(body, marker(key)) },
        // A lost answer or a 5xx may hide a comment that landed: the retry looks for it first.
        landed: async () => {
          // Every comment changed since: an edit to older comments also moves them into this listing.
          const listed = await this.gh.paged(path, { since }, Number.POSITIVE_INFINITY).catch((error: unknown) => {
            throw new LookupFailed("lookup", { cause: error });
          });
          const found = ours(listed);
          return found && { status: 201, text: JSON.stringify(found) };
        },
      })
      .catch((error: unknown) => {
        // Only the POST's own answer says whether the write is refused: a failed lookup propagates as it was.
        if (error instanceof LookupFailed) throw error.cause;
        throw refusedForGood(error) ? new CommentRejectedError(error.message, { cause: error }) : error;
      });
    return c.html_url;
  }
}

/**
 * Incident issues on GitHub. An issue is the factory's for a key when a Bot opened it and its body ends with the key's
 * footer, so a redelivered incident finds the issue it opened and opens no second one.
 */
export class GitHubIncidents implements IncidentTracker {
  constructor(private readonly gh: GitHubApi) {}

  async file({ repository, key, title, body, labels }: IncidentIssue, since: Date): Promise<FiledIssue> {
    const path = `/repos/${repository}/issues`;
    const ours = (issues: Array<any>) => issues.find((i) => i.user?.type === "Bot" && footerKey(i.body) === key);
    // An issue opened for the key is no older than its first attempt; the margin covers GitHub's clock.
    const changed = { state: "all", since: new Date(since.getTime() - CLOCK_MARGIN_MS).toISOString() };
    const listed = () => this.gh.paged(path, changed, Number.POSITIVE_INFINITY);
    const existing = ours(await listed());
    if (existing) return { url: existing.html_url, number: existing.number };
    const issue = await this.gh.json("POST", path, {
      json: { title, body: boundedComment(body, marker(key)), labels },
      landed: async () => {
        const found = ours(await listed());
        return found && { status: 201, text: JSON.stringify(found) };
      },
    });
    return { url: issue.html_url, number: issue.number };
  }

  /** REST shows no closer on a `closed` event; GraphQL's ClosedEvent names the pull request or commit that closed it. */
  async resolution(repository: string, number: number): Promise<IncidentResolution> {
    const [owner, name] = repository.split("/");
    const answer = await this.gh.json("POST", "/graphql", {
      json: { query: CLOSER_QUERY, variables: { owner, name, number } },
    });
    if (answer?.errors?.length) throw new Error(`GraphQL: ${answer.errors.map((e: any) => e.message).join("; ")}`);
    const issue = answer?.data?.repository?.issue;
    if (!issue) throw new Error(`no issue ${repository}#${number}`);
    if (issue.state === "OPEN") return { state: "open" };
    const closer = issue.timelineItems?.nodes?.[0]?.closer;
    const commit = closer?.__typename === "PullRequest" ? closer.mergeCommit?.oid : closer?.oid;
    return issue.stateReason === "COMPLETED" && typeof commit === "string"
      ? { state: "fixed", commit }
      : { state: "closed" };
  }

  async contains(repository: string, commit: string, revision: string): Promise<boolean> {
    const path = `/repos/${repository}/compare/${encodeURIComponent(commit)}...${encodeURIComponent(revision)}`;
    // Page 2 of one commit per page carries the status without the commits and file diffs, which run to megabytes.
    const compared = await this.gh.json("GET", path, { params: { per_page: 1, page: 2 }, ok: [200, 404] });
    // `ahead`: the revision has the commit and more; `identical`: it is the commit.
    return compared?.status === "ahead" || compared?.status === "identical";
  }
}

/** An issue's state and what closed it last: a merged pull request (its merge commit) or a commit. */
const CLOSER_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      stateReason
      timelineItems(itemTypes: [CLOSED_EVENT], last: 1) {
        nodes { ... on ClosedEvent { closer { __typename ... on PullRequest { mergeCommit { oid } } ... on Commit { oid } } } }
      }
    }
  }
}`;
