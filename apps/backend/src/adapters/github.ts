/** GitHub REST client and the GitHub IntakeAdapter. */
import { marker, markerKey, type IntakeAdapter, type Ticket } from "./intake.js";

import type { TokenSource } from "../github-app.js";

const API = "https://api.github.com";

export class GitHubError extends Error {
  override name = "GitHubError";
  /** The HTTP status, when the error is an unexpected response. */
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export type Params = Record<string, string | number>;

export interface RequestOptions {
  params?: Params;
  json?: unknown;
}

/** What the intake needs from GitHub. Tests pass a fake; `GitHub` is the real client. */
export interface GitHubApi {
  paged(path: string, params?: Params, limit?: number): Promise<any[]>;
  json(method: string, path: string, opts?: RequestOptions & { ok?: readonly number[] }): Promise<any>;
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
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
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
      try {
        r = await this.#once(method, path, opts);
      } catch (e) {
        if (attempt === 3) throw new GitHubError(`${method} ${path}: ${e instanceof Error ? e.name : "Error"}`);
        await this.#sleep(2 ** attempt * 1000);
        continue;
      }
      if (r.status === 502 || r.status === 503 || r.status === 504 || (r.status === 403 && r.text.toLowerCase().includes("rate limit"))) {
        await this.#sleep(2 ** attempt * 5 * 1000);
        continue;
      }
      return r;
    }
    return r!;
  }

  async json(method: string, path: string, opts: RequestOptions & { ok?: readonly number[] } = {}): Promise<any> {
    const ok = opts.ok ?? [200, 201];
    const r = await this.request(method, path, opts);
    if (!ok.includes(r.status)) {
      throw new GitHubError(`${method} ${path}: HTTP ${r.status}: ${head(r.text, 300)}`, r.status);
    }
    return r.text.length > 0 ? JSON.parse(r.text) : null;
  }

  async paged(path: string, params?: Params, limit = 1000): Promise<any[]> {
    const out: any[] = [];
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
  event?: string;
  label?: { name?: string | null } | null;
  assignee?: { login?: string | null } | null;
  actor?: { type?: string | null } | null;
  created_at?: string | null;
}

/**
 * The issue_assigned trigger: was the issue assigned to a login in `assignees` (by a
 * person, not a bot) at a moment when it already carried a label in `labels`?
 *
 * events: the issue's timeline from GET /repos/{repo}/issues/{n}/events, oldest first.
 */
export function assignedWithLabel(events: readonly TimelineEvent[], assignees: ReadonlySet<string>, labels: ReadonlySet<string>): boolean {
  return lastAssignment(events, assignees, labels) !== null;
}

/** When the latest assignment that meets the issue_assigned trigger happened (its event's created_at), or null. */
export function lastAssignment(events: readonly TimelineEvent[], assignees: ReadonlySet<string>, labels: ReadonlySet<string>): string | null {
  let last: string | null = null;
  const present = new Set<string>();
  for (const ev of events) {
    const kind = ev.event;
    const name = ev.label?.name;
    if (kind === "labeled" && name) {
      present.add(name);
    } else if (kind === "unlabeled" && name) {
      present.delete(name);
    } else if (kind === "assigned") {
      const who = ev.assignee?.login;
      const byBot = ev.actor?.type === "Bot";
      if (who != null && assignees.has(who) && !byBot && [...present].some((l) => labels.has(l))) last = ev.created_at ?? "";
    }
  }
  return last;
}

export type Trigger = readonly [name: string, assignees: readonly string[], labels: readonly string[]];

/**
 * IntakeAdapter for GitHub Issues on one repository. Each trigger is an automation's
 * issue_assigned trigger, (name, assignees, labels), whose filters combine with AND.
 * An issue is handled by the first trigger, in the order given, that it matches.
 */
export class GitHubIntake implements IntakeAdapter {
  readonly #triggers: Array<[string, Set<string>, Set<string>]>;

  constructor(readonly gh: GitHubApi, readonly repo: string, triggers: readonly Trigger[]) {
    this.#triggers = triggers.map(([name, assignees, labels]) => [name, new Set(assignees), new Set(labels)]);
  }

  #ticket(issue: any, comments: any[]): Ticket {
    return {
      source: "github",
      ref: `${this.repo}#${issue.number}`,
      repo: this.repo,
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
        from_factory: markerKey(c.body || "") !== null,
      })),
    };
  }

  #comments(number: number): Promise<any[]> {
    return this.gh.paged(`/repos/${this.repo}/issues/${number}/comments`);
  }

  /**
   * (automation, ticket) for each open issue, oldest first, that a login in a trigger's
   * `assignees` was assigned to while the issue already carried a label in that trigger's
   * `labels`, and that still carries one of them.
   */
  async poll(): Promise<Array<[string, Ticket]>> {
    const out = new Map<number, [string, Ticket]>();
    for (const [name, assignees, labels] of this.#triggers) {
      const found = new Map<number, any>();
      for (const login of [...assignees].sort()) {
        const issues = await this.gh.paged(`/repos/${this.repo}/issues`, {
          state: "open",
          assignee: login,
          sort: "created",
          direction: "asc",
        });
        for (const issue of issues) {
          if ("pull_request" in issue || !(issue.labels ?? []).some((lbl: any) => labels.has(lbl.name))) continue;
          found.set(issue.number, issue);
        }
      }
      for (const number of [...found.keys()].sort((a, b) => a - b)) {
        if (out.has(number)) continue;
        // Read the timeline on every poll: a reassignment after a finished run starts a new one.
        const events = await this.gh.paged(`/repos/${this.repo}/issues/${number}/events`);
        const assignedAt = lastAssignment(events, assignees, labels);
        if (assignedAt === null) continue;
        out.set(number, [name, { ...this.#ticket(found.get(number), []), assigned_at: assignedAt }]);
      }
    }
    return [...out.keys()].sort((a, b) => a - b).map((n) => out.get(n)!);
  }

  async get(ref: string): Promise<Ticket> {
    const [repo, number] = splitRef(ref);
    const issue = await this.gh.json("GET", `/repos/${repo}/issues/${number}`);
    return this.#ticket(issue, await this.#comments(number));
  }

  async comment(ref: string, key: string, body: string): Promise<string> {
    const [repo, number] = splitRef(ref);
    for (const c of await this.#comments(number)) {
      if (markerKey(c.body || "") === key) return c.html_url;
    }
    const c = await this.gh.json("POST", `/repos/${repo}/issues/${number}/comments`, { json: { body: `${body}\n\n${marker(key)}` } });
    return c.html_url;
  }
}
