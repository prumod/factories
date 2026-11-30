/**
 * Fakes of the outside world for the step handler tests: GitHub (REST, in memory), OpenSandbox
 * (commands run in a local directory that stands in for the sandbox's root), Claude Code (a
 * callback that writes the result file), and a git remote on disk.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { GitHubError } from "../src/adapters/github.js";
import type { GitHubApi, Params } from "../src/adapters/github.js";
import { markerKey } from "../src/adapters/intake.js";
import type { AgentProvider, SchedulerSettings } from "../src/config.js";
import type {
  CommandResult,
  CreateSandbox,
  RestoreSandbox,
  RunOptions,
  SandboxClient,
  SandboxInfo,
} from "../src/ctx.js";
import type {
  AccessRequestRow,
  AttachableStake,
  CodeHostConnection,
  ConnectionDraft,
  Db,
  DecideAccessOutcome,
  Registration,
  RepositoryIdentity,
  RevertPending,
  Run,
  RunFields,
  RunState,
  StakeAttachment,
  StakeGrade,
  StakeGradeEntry,
  StakeScheduleRow,
  Step,
  StepEnd,
  StepFields,
} from "../src/db.js";
import { eventId } from "../src/event-id.js";
import type { EventKind, EventRow, NewEvent } from "../src/events.js";
import { codepointCompare } from "../src/paths.js";
import { attachmentKind } from "../src/schedule.js";
import type { Schedule } from "../src/schedule.js";
import { trackTmpDir } from "./tmp-dirs.js";

type Dict = Record<string, any>;

/** A fresh temp directory, removed when the test file ends (remove-tmp-dirs.ts). */
export function tmp(prefix = "factory-test-"): string {
  return trackTmpDir(mkdtempSync(join(tmpdir(), prefix)));
}

export function sh(cwd: string, cmd: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("sh", ["-c", cmd], { cwd, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
}

export const AUTHOR = {
  GIT_AUTHOR_NAME: "seed",
  GIT_AUTHOR_EMAIL: "seed@example.test",
  GIT_COMMITTER_NAME: "seed",
  GIT_COMMITTER_EMAIL: "seed@example.test",
};

/** A bare git remote with a main branch: a tiny Node project, a test, a CI workflow and a test script. */
export function makeRemote(): { remote: string; seed: string; base: string } {
  const root = tmp("factory-remote-");
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  sh(root, `git init --quiet --bare -b main ${remote} && git init --quiet -b main ${seed}`);
  const files: Record<string, string> = {
    "package.json": '{"name":"demo","scripts":{"test":"sh run-tests.sh"}}\n',
    "src/index.js": "module.exports = (a, b) => a + b;\n",
    "test/index.test.js": "test('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n",
    ".github/workflows/ci.yml": "on: push\n",
    "run-tests.sh": "echo tests ran; grep -q 'a + b' src/index.js\n",
  };
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, p)), { recursive: true });
    writeFileSync(join(seed, p), text);
  }
  sh(
    seed,
    `git add -A && git commit --quiet -m seed && git remote add origin ${remote} && git push --quiet origin main`,
    AUTHOR,
  );
  return { remote, seed, base: sh(seed, "git rev-parse HEAD") };
}

export function remoteSha(remote: string, ref: string): string | null {
  const r = spawnSync("git", ["-C", remote, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

// ---- GitHub ----

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: Array<string>;
  assignees: Array<string>;
  created_at: string;
  events: Array<Dict>;
  /** The login of the person who opened it (default `alice`). */
  author?: string;
  /** A pull request: GitHub lists pull requests among the issues, marked by `pull_request`. */
  pull_request?: boolean;
}

interface FakeDefinitionsRepo {
  branches: Map<string, string>;
  commits: Map<string, Array<{ path: string; sha: string }>>;
  blobs: Map<string, string>;
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** GitHub REST on one repository, in memory. Answers only the routes the factory calls. */
export class FakeGitHub implements GitHubApi {
  issues = new Map<number, FakeIssue>();
  comments: Array<{
    id: number;
    issue: number;
    body: string;
    created_at: string;
    html_url: string;
    user: { login: string; type?: string };
    author_association?: string;
  }> = [];
  /** The time of the next comment `comment()` leaves: tests move it to place a comment before or after a run. */
  commentClock = new Date();
  pulls: Array<Dict> = [];
  calls: Array<string> = [];
  /** Actions workflow runs per head sha; a function may hang (a process that dies mid-wait). */
  workflowRuns: (sha: string) => Promise<Array<Dict>> = async () => [
    { name: "ci", status: "completed", conclusion: "success", html_url: "https://ci.example.test/1" },
  ];
  /** The jobs of one workflow run, by run id. */
  workflowJobs: (runId: number) => Promise<Array<Dict>> = async () => [];
  /** The plain-text log of one job, by job id. */
  jobLog: (jobId: number) => Promise<string> = async () => "";
  private nextId = 100;
  /** Definitions repos the App is installed on, by `owner/name`. Any other repo answers 404, as GitHub does for an uninstalled App. */
  private repos = new Map<string, FakeDefinitionsRepo>();
  /** When set, every definitions-repo call fails with it (an outage, a rate limit). */
  definitionsError: GitHubError | null = null;

  /** The repository's name now: `rename` changes it, as a rename on GitHub does. */
  repo: string;

  constructor(repo: string) {
    this.repo = repo;
  }

  /** The names the repository had: GitHub redirects each of them to it until another repository takes the name. */
  private formerNames: Array<string> = [];

  /** GitHub's id of the repository: a rename keeps it. */
  id = 1;

  /** A repository that took a name this one had; it answers for that name. */
  private squatter: FakeGitHub | null = null;

  /** GitHub renames the repository: its issues stay, its API answers under the new name, and the old name redirects. */
  rename(to: string): void {
    this.formerNames.push(this.repo);
    this.repo = to;
  }

  /** Another repository takes the name this one had before its last rename. The old name stops redirecting and answers for the new repository. */
  takeFormerName(): FakeGitHub {
    const name = this.formerNames.pop();
    if (name === undefined) throw new Error("FakeGitHub: the repository was never renamed");
    this.squatter = new FakeGitHub(name);
    this.squatter.id = this.id + 1;
    return this.squatter;
  }

  /** Commit `files` (path -> text) to `branch` of a definitions repo the App is installed on; returns the commit SHA. */
  pushDefinitions(repo: string, branch: string, files: Record<string, string>): string {
    const r = this.repos.get(repo) ?? { branches: new Map(), commits: new Map(), blobs: new Map() };
    this.repos.set(repo, r);
    const tree = Object.entries(files).map(([path, text]) => {
      const sha = sha1(`blob ${text}`);
      r.blobs.set(sha, text);
      return { path, sha };
    });
    const sha = sha1(`commit ${repo} ${branch} ${JSON.stringify(tree)} ${r.commits.size}`);
    r.commits.set(sha, tree);
    r.branches.set(branch, sha);
    return sha;
  }

  private definitionsRoute(method: string, path: string, p: Params): any | undefined {
    const m = /^\/repos\/([^/]+\/[^/]+)\/git\/(.*)$/.exec(path);
    if (!m || method !== "GET" || m[1] === this.repo) return undefined;
    if (this.definitionsError) throw this.definitionsError;
    const r = this.repos.get(m[1]!);
    if (!r) throw new GitHubError(`${method} ${path}: HTTP 404: {"message":"Not Found"}`, 404);
    const missing = () => new GitHubError(`${method} ${path}: HTTP 404: {"message":"Not Found"}`, 404);
    let g: RegExpExecArray | null;
    if ((g = /^ref\/heads\/(.+)$/.exec(m[2]!))) {
      const sha = r.branches.get(g[1]!);
      if (!sha) throw missing();
      return { ref: `refs/heads/${g[1]}`, object: { sha, type: "commit" } };
    }
    if ((g = /^trees\/([0-9a-f]{40})$/.exec(m[2]!))) {
      const tree = r.commits.get(g[1]!);
      if (!tree || String(p.recursive) !== "1") throw missing();
      return {
        sha: g[1],
        truncated: false,
        tree: [
          ...tree.map((f) => ({
            path: f.path,
            mode: "100644",
            type: "blob",
            sha: f.sha,
            size: r.blobs.get(f.sha)!.length,
          })),
          { path: "ignored-submodule", mode: "160000", type: "commit", sha: "0".repeat(40) },
        ],
      };
    }
    if ((g = /^blobs\/([0-9a-f]{40})$/.exec(m[2]!))) {
      const text = r.blobs.get(g[1]!);
      if (text === undefined) throw missing();
      return {
        sha: g[1],
        size: text.length,
        encoding: "base64",
        content: Buffer.from(text)
          .toString("base64")
          .replaceAll(/(.{60})/g, "$1\n"),
      };
    }
    return undefined;
  }

  issue(n: number, over: Partial<FakeIssue> = {}): FakeIssue {
    const i: FakeIssue = {
      number: n,
      title: `Add a feature ${n}`,
      body: "Please add it.",
      state: "open",
      labels: [],
      assignees: [],
      created_at: new Date(Date.now() - 3_600_000).toISOString(),
      events: [],
      ...over,
    };
    this.issues.set(n, i);
    return i;
  }

  private issueJson(i: FakeIssue): Dict {
    return {
      number: i.number,
      title: i.title,
      body: i.body,
      state: i.state,
      html_url: `https://github.example.test/${this.repo}/issues/${i.number}`,
      user: { login: i.author ?? "alice" },
      labels: i.labels.map((name) => ({ name })),
      assignees: i.assignees.map((login) => ({ login })),
      created_at: i.created_at,
      ...(i.pull_request ? { pull_request: {} } : {}),
    };
  }

  /** A comment a person (or, with `type: "Bot"`, a bot account) left on an issue or pull request. */
  comment(
    issue: number,
    body: string,
    over: { login?: string; type?: "User" | "Bot"; at?: Date; author_association?: string } = {},
  ): void {
    const id = this.nextId++;
    this.comments.push({
      id,
      issue,
      body,
      created_at: (over.at ?? this.commentClock).toISOString(),
      html_url: `https://github.example.test/${this.repo}/issues/${issue}#c${id}`,
      user: { login: over.login ?? "alice", type: over.type ?? "User" },
      author_association: over.author_association ?? "OWNER",
    });
  }

  /** Comments the factory posted on an issue, by marker key, with how many times each was posted. */
  markers(issue: number): Map<string, number> {
    const m = new Map<string, number>();
    for (const c of this.comments.filter((c) => c.issue === issue)) {
      const k = markerKey(c.body);
      if (k) m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  }

  async paged(path: string, params: Params = {}): Promise<Array<any>> {
    return this.json("GET", path, { params });
  }

  async text(path: string): Promise<string> {
    this.calls.push(`GET ${path}`);
    const m = /\/actions\/jobs\/(\d+)\/logs$/.exec(path);
    if (m) return this.jobLog(Number(m[1]));
    throw new Error(`FakeGitHub: no text route for ${path}`);
  }

  async json(method: string, path: string, opts: { params?: Params; json?: any } = {}): Promise<any> {
    this.calls.push(`${method} ${path}`);
    const defs = this.definitionsRoute(method, path, opts.params ?? {});
    if (defs !== undefined) return defs;
    if (this.squatter && (path === `/repos/${this.squatter.repo}` || path.startsWith(`/repos/${this.squatter.repo}/`)))
      return this.squatter.json(method, path, opts);
    if (method === "GET" && path === `/repositories/${this.id}`) return { id: this.id, full_name: this.repo };
    const known = [this.repo, ...this.formerNames].find((name) => path === `/repos/${name}`);
    if (method === "GET" && known !== undefined) return { id: this.id, full_name: this.repo };
    const base = `/repos/${this.repo}`;
    const former = this.formerNames.find((name) => path.startsWith(`/repos/${name}/`));
    if (former !== undefined) path = base + path.slice(`/repos/${former}`.length);
    if (!path.startsWith(base)) throw new Error(`unexpected repo in ${path}`);
    const rest = path.slice(base.length);
    const p = opts.params ?? {};
    let m: RegExpExecArray | null;
    if (method === "GET" && rest === "/issues") {
      return [...this.issues.values()]
        .filter((i) => i.state === p.state && (p.assignee === undefined || i.assignees.includes(String(p.assignee))))
        .flatMap((i) =>
          p.labels === undefined ||
          String(p.labels)
            .split(",")
            .every((l) => i.labels.includes(l))
            ? [this.issueJson(i)]
            : [],
        );
    }
    if (method === "GET" && rest === "/issues/comments") {
      return this.comments
        .filter((c) => p.since === undefined || c.created_at >= String(p.since))
        .map((c) => ({ ...c, issue_url: `https://github.example.test/repos/${this.repo}/issues/${c.issue}` }));
    }
    if ((m = /^\/issues\/(\d+)$/.exec(rest))) {
      const i = this.issues.get(Number(m[1]))!;
      if (method === "PATCH") Object.assign(i, { state: opts.json.state });
      return this.issueJson(i);
    }
    if ((m = /^\/issues\/(\d+)\/events$/.exec(rest))) return this.issues.get(Number(m[1]))!.events;
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest))) {
      const n = Number(m[1]);
      if (method === "GET") return this.comments.filter((c) => c.issue === n);
      const c = {
        id: this.nextId++,
        issue: n,
        body: opts.json.body,
        created_at: new Date().toISOString(),
        html_url: `https://github.example.test/${this.repo}/issues/${n}#c${this.nextId}`,
        user: { login: "factory-bot" },
      };
      this.comments.push(c);
      return c;
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(rest)) && method === "POST") {
      const pr = this.pulls.find((x) => x.number === Number(m![1]))!;
      pr.labels = [...new Set([...pr.labels, ...opts.json.labels])];
      return pr.labels.map((name: string) => ({ name }));
    }
    if (rest === "/pulls" && method === "GET") {
      const [, branch] = String(p.head).split(":");
      return this.pulls.filter((x) => x.head === branch);
    }
    if (rest === "/pulls" && method === "POST") {
      const pr = { number: this.nextId++, ...opts.json, state: "open", labels: [], merged_at: null, html_url: "" };
      pr.html_url = `https://github.example.test/${this.repo}/pull/${pr.number}`;
      this.pulls.push(pr);
      return pr;
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(rest)) && method === "PATCH") {
      const pr = this.pulls.find((x) => x.number === Number(m![1]))!;
      Object.assign(pr, opts.json);
      return pr;
    }
    if (rest === "/actions/runs" && method === "GET")
      return { workflow_runs: await this.workflowRuns(String(p.head_sha)) };
    if ((m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest)) && method === "GET") {
      const page = Number(p.page ?? 1);
      const perPage = Number(p.per_page ?? 30);
      return { jobs: (await this.workflowJobs(Number(m[1]))).slice((page - 1) * perPage, page * perPage) };
    }
    throw new Error(`FakeGitHub: no route for ${method} ${path}`);
  }
}

// ---- OpenSandbox + Claude Code ----

export interface AgentCall {
  skill: string;
  root: string;
  command: string;
  envs: Record<string, string>;
  sandbox: string;
}

/** What the fake Claude Code does in the sandbox: write files under call.root; returns its exit code. */
export type Agent = (call: AgentCall) => number | void;

export function writeIn(root: string, path: string, text: string): void {
  const p = join(root, path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

/** Every file under dir, recursively (no symlinks followed). */
export function walkFiles(dir: string): Array<string> {
  const out: Array<string> = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/**
 * OpenSandbox with each sandbox a local directory that stands in for its filesystem root.
 * Commands run in `sh` with every /workspace path moved under that directory; the Claude
 * command calls the agent callback instead. Records every create, command and upload.
 */
export class LocalSandboxes implements SandboxClient {
  roots = new Map<string, string>();
  created: Array<CreateSandbox> = [];
  deleted: Array<string> = [];
  commands: Array<{ id: string; command: string; opts: RunOptions }> = [];
  uploads: Array<{ id: string; path: string; size: number }> = [];
  /** Snapshots taken right after the inputs are extracted: every file's path relative to the root. */
  extracted: Array<Array<string>> = [];
  /** Hooks run before a command: return a result to replace it. */
  before: Array<(id: string, command: string) => CommandResult | void> = [];
  private n = 0;

  constructor(public agent: Agent) {}

  /** A fresh sandbox, or, when `restoreFrom` names a snapshot, one with a copy of that snapshot's filesystem. */
  async create(opts: CreateSandbox): Promise<string> {
    this.created.push(opts);
    return this.#boot(opts);
  }

  /** A new sandbox: a copy of the snapshot's filesystem when `restoreFrom` is set, else empty; either way its workspace and home exist. */
  #boot(opts: RestoreSandbox): string {
    const id = `sb-${++this.n}`;
    const root = tmp("factory-sandbox-");
    if (opts.restoreFrom !== undefined) {
      const snapDir = this.snapshotDirs.get(opts.restoreFrom);
      if (!snapDir) throw new Error(`no snapshot ${opts.restoreFrom}`);
      cpSync(snapDir, root, { recursive: true, verbatimSymlinks: true });
    }
    mkdirSync(join(root, "workspace"), { recursive: true });
    mkdirSync(join(root, opts.home), { recursive: true });
    this.roots.set(id, root);
    this.metadata.set(id, opts.metadata);
    if (opts.restoreFrom !== undefined) this.restores.push({ snapshot: opts.restoreFrom, sandbox: id });
    return id;
  }

  async list(): Promise<Array<SandboxInfo>> {
    return [...this.roots.keys()].flatMap((id) => {
      const s = { id, metadata: this.metadata.get(id) };
      return this.deleted.includes(s.id) ? [] : [s];
    });
  }

  async delete(id: string): Promise<void> {
    this.deleted.push(id);
  }

  /** Snapshots taken, by sandbox, in order (spec #178). */
  snapshots: Array<{ sandbox: string; snapshot: string }> = [];
  /** Sandboxes restored from a snapshot, in order (spec #178). */
  restores: Array<{ snapshot: string; sandbox: string }> = [];
  /** The options of each restore, in order: a test checks their create-time environment (spec #178). */
  restoreOpts: Array<RestoreSandbox> = [];
  /** Snapshots deleted, by id (spec #178). */
  snapshotsDeleted: Array<string> = [];
  /** Each live snapshot's directory, which holds a copy of the sandbox's filesystem as it was when snapshotted. */
  private snapshotDirs = new Map<string, string>();
  private metadata = new Map<string, Record<string, string>>();

  /** Snapshots a live sandbox: a copy of its filesystem under a new id. A deleted sandbox cannot be snapshotted. */
  async snapshot(id: string): Promise<string> {
    const root = this.root(id);
    const snapshot = `snap-${id}-${this.snapshots.length + 1}`;
    const dir = tmp("factory-snapshot-");
    cpSync(root, dir, { recursive: true, verbatimSymlinks: true });
    this.snapshotDirs.set(snapshot, dir);
    this.snapshots.push({ sandbox: id, snapshot });
    return snapshot;
  }

  /** A new sandbox with a copy of the snapshot's filesystem. Its options carry no image: the snapshot holds it. */
  async restore(snapshot: string, opts: RestoreSandbox): Promise<string> {
    this.restoreOpts.push(opts);
    return this.create({ ...opts, image: "", restoreFrom: snapshot });
  }

  async deleteSnapshot(snapshot: string): Promise<void> {
    this.snapshotsDeleted.push(snapshot);
    const dir = this.snapshotDirs.get(snapshot);
    if (dir) rmSync(dir, { recursive: true, force: true });
    this.snapshotDirs.delete(snapshot);
  }

  root(id: string): string {
    const r = this.roots.get(id);
    if (!r) throw new Error(`no sandbox ${id}`);
    if (this.deleted.includes(id)) throw new Error(`sandbox ${id} was deleted`);
    return r;
  }

  async upload(id: string, path: string, data: Uint8Array): Promise<void> {
    this.uploads.push({ id, path, size: data.length });
    writeIn(this.root(id), path, "");
    writeFileSync(join(this.root(id), path), data);
  }

  async download(id: string, path: string): Promise<Buffer | null> {
    const p = join(this.root(id), path);
    return existsSync(p) && statSync(p).isFile() ? readFileSync(p) : null;
  }

  async run(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
    this.commands.push({ id, command, opts });
    for (const hook of this.before) {
      const r = hook(id, command);
      if (r) return r;
    }
    const root = this.root(id);
    const envs = opts.envs ?? {};
    if (command.startsWith("tar -xzf /workspace/.factory-input.tgz -C / ")) {
      // The real command also sets git's safe.directory globally: not on this host.
      const r = spawnSync(
        "sh",
        [
          "-c",
          `tar -xzf workspace/.factory-input.tgz -C . --no-same-owner && rm -f workspace/.factory-input.tgz && mkdir -p workspace/.factory/evidence`,
        ],
        { cwd: root, encoding: "utf8" },
      );
      this.extracted.push(
        walkFiles(root)
          .map((f) => f.slice(root.length + 1))
          .sort(),
      );
      return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    }
    if (command.startsWith("unset ANTHROPIC_API_KEY;") || command.startsWith("cd /workspace/repo && agy -p ")) {
      const skill = /`([a-z]+)` step\. Follow the/.exec(command)?.[1] ?? "?";
      const code = this.agent({ skill, root, command, envs, sandbox: id }) ?? 0;
      return { exitCode: code, stdout: "", stderr: "" };
    }
    const local = command.replaceAll("/workspace", `${root}/workspace`);
    const r = spawnSync("sh", ["-c", local], {
      cwd: join(root, "workspace"),
      env: { PATH: process.env.PATH, HOME: join(root, "home/agent"), ...envs },
      encoding: "utf8",
    });
    return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  }

  cleanup(): void {
    for (const r of this.roots.values()) rmSync(r, { recursive: true, force: true });
    for (const dir of this.snapshotDirs.values()) rmSync(dir, { recursive: true, force: true });
  }
}

/** Claude Code's session file in the sandbox's home: what `claude --continue` resumes (spec #178). */
const SESSION_FILE = "home/agent/.claude/projects/-workspace-repo/session.json";

/**
 * The session of one Claude Code turn. A fresh turn starts a session named after its sandbox. A continued turn resumes the
 * session in the sandbox's files, so a restored sandbox keeps its session only if its filesystem does. Null: nothing to continue.
 */
function claudeSession(call: AgentCall): string | null {
  const file = join(call.root, SESSION_FILE);
  if (!/ -p --continue /.test(call.command)) {
    writeIn(call.root, SESSION_FILE, JSON.stringify({ session_id: `session-${call.sandbox}` }));
  } else if (!existsSync(file)) {
    return null;
  }
  return JSON.parse(readFileSync(file, "utf8")).session_id;
}

/**
 * A Claude Code stand-in: a canned result per skill, plus optional extra work in the sandbox. Each turn's transcript names
 * its session; `claude --continue` with no session to continue fails as Claude Code does (exit 1, no result).
 */
export function cannedAgent(results: Record<string, (call: AgentCall) => Dict>, transcriptExtra = ""): Agent {
  return (call) => {
    const make = results[call.skill];
    if (!make) throw new Error(`no canned result for ${call.skill}`);
    const session = call.command.startsWith("unset ANTHROPIC_API_KEY;") ? claudeSession(call) : undefined;
    if (session === null) return 1;
    const result = make(call);
    writeIn(
      call.root,
      "workspace/.factory/transcript.jsonl",
      [
        JSON.stringify({ type: "system", subtype: "init", model: "model-a", session_id: session }),
        JSON.stringify({
          type: "assistant",
          message: { model: "model-a", content: [{ type: "text", text: `working ${transcriptExtra}` }] },
        }),
        JSON.stringify({ type: "result", is_error: false, modelUsage: { "model-a": {}, "model-b": {} } }),
      ].join("\n") + "\n",
    );
    writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(result));
    return 0;
  };
}

// ---- an in-memory store for handler tests ----

/** The Db calls the step handlers make, in memory. Anything else throws. */
export class MemDb implements Partial<Db> {
  runs = new Map<string, Run>();
  steps = new Map<string, Step>();
  /** The outbox, as PgDb.eventsForRun lists it: insertion order, one row per business key. */
  outbox: Array<EventRow> = [];
  private connections: Array<CodeHostConnection> = [];
  private registered: Array<Registration> = [];
  private drafts = new Map<string, ConnectionDraft>();
  private access = new Map<string, AccessRequestRow>();

  async codeHostConnections(): Promise<Array<CodeHostConnection>> {
    return structuredClone(this.connections);
  }
  async addCodeHostConnection({
    kind,
    installation_id,
    account_name,
  }: Pick<CodeHostConnection, "kind" | "installation_id" | "account_name">): Promise<CodeHostConnection> {
    let stored = this.connections.find((c) => c.kind === kind && c.installation_id === installation_id);
    if (!stored) {
      stored = { id: this.connections.length + 1, kind, installation_id, account_name, created_at: new Date() };
      this.connections.push(stored);
    }
    return structuredClone(stored);
  }
  private targets = new Map<string, number>();
  async targetRepoId(factory: string, repo: string): Promise<number | null> {
    return this.targets.get(`${factory} ${repo.toLowerCase()}`) ?? null;
  }
  async pinTargetRepo(factory: string, repo: string, repoId: number): Promise<void> {
    const key = `${factory} ${repo.toLowerCase()}`;
    if (!this.targets.has(key)) this.targets.set(key, repoId);
  }
  private githubRuns() {
    return [...this.runs.values()].filter((run) => (run.ticket as { source?: string }).source === "github");
  }
  async unclaimedRepoNames(): Promise<Array<string>> {
    return [
      ...new Set(
        this.githubRuns()
          .filter((run) => (run.ticket as { repo_id?: number }).repo_id === undefined)
          .map((run) => run.issue_ref.slice(0, run.issue_ref.indexOf("#"))),
      ),
    ];
  }
  async claimRuns(name: string, repoId: number): Promise<void> {
    for (const run of this.githubRuns()) {
      const ticket = run.ticket as { repo_id?: number };
      if (ticket.repo_id === undefined && run.issue_ref.toLowerCase().startsWith(`${name.toLowerCase()}#`))
        ticket.repo_id = repoId;
    }
  }
  async followRepoRename(repo: RepositoryIdentity): Promise<void> {
    for (const run of this.githubRuns()) {
      const ticket = run.ticket as { repo?: string; ref?: string; number?: number; repo_id?: number };
      if (ticket.repo_id !== repo.id) continue;
      run.issue_ref = `${repo.name}#${ticket.number}`;
      ticket.repo = repo.name;
      ticket.ref = run.issue_ref;
    }
  }
  /** The registrations as an older deployment stored them: without the repository's id. */
  forgetRepoIds(): void {
    for (const r of this.registered) r.repo_id = null;
  }
  async registrations(): Promise<Array<Registration>> {
    return structuredClone(this.registered);
  }
  async addRegistration(repo: RepositoryIdentity, connectionId: number): Promise<Registration | null> {
    if (!this.connections.some((c) => c.id === connectionId)) throw new Error(`no connection ${connectionId}`);
    if (this.registered.some((r) => r.repo_id === repo.id || r.repo.toLowerCase() === repo.name.toLowerCase()))
      return null;
    const registration: Registration = {
      id: this.registered.length + 1,
      repo: repo.name,
      repo_id: repo.id,
      connection_id: connectionId,
      created_at: new Date(),
    };
    this.registered.push(registration);
    return structuredClone(registration);
  }
  async updateRegistration(id: number, repo: RepositoryIdentity): Promise<void> {
    const registration = this.registered.find((r) => r.id === id)!;
    registration.repo = repo.name;
    registration.repo_id = repo.id;
  }
  async addConnectionDraft(draft: ConnectionDraft): Promise<void> {
    if (this.drafts.has(draft.id)) throw new Error(`draft ${draft.id} exists`);
    this.drafts.set(draft.id, structuredClone(draft));
  }
  async connectionDraft(id: string, at: Date): Promise<ConnectionDraft | null> {
    const draft = this.drafts.get(id);
    return draft && draft.expires_at > at ? structuredClone(draft) : null;
  }
  async deleteConnectionDraft(id: string): Promise<void> {
    this.drafts.delete(id);
  }

  async accessRequests(): Promise<Array<AccessRequestRow>> {
    return [...this.access.values()].map((r) => structuredClone(r));
  }
  async accessRequest(login: string): Promise<AccessRequestRow | null> {
    const row = this.access.get(login.toLowerCase());
    return row ? structuredClone(row) : null;
  }
  async recordAccessRequest(
    user: Pick<AccessRequestRow, "login" | "name" | "avatar_url">,
    at: Date = new Date(),
  ): Promise<AccessRequestRow> {
    const key = user.login.toLowerCase();
    let row = this.access.get(key);
    if (!row) {
      row = { id: this.access.size + 1, ...user, status: "pending", requested_at: at, decided_at: null };
      this.access.set(key, row);
    }
    return structuredClone(row);
  }
  async decideAccessRequest(
    login: string,
    decision: "approved" | "denied",
    at: Date = new Date(),
  ): Promise<DecideAccessOutcome> {
    const key = login.toLowerCase();
    const row = this.access.get(key);
    if (!row) return { kind: "not_found" };
    if (row.status !== "pending") return { kind: "already_decided", request: structuredClone(row) };
    row.status = decision;
    row.decided_at = at;
    return { kind: "decided", request: structuredClone(row) };
  }

  addRun(over: Partial<Run> & { id: string; ticket: Dict }): Run {
    const t = new Date();
    const run: Run = {
      factory: "factory-test",
      issue_ref: over.ticket.ref,
      state: "triage",
      state_seq: 2,
      state_entered_at: t,
      arrival_at: t,
      factory_version: "v",
      fix_attempts: 0,
      plan: null,
      verdict: null,
      verdict_history: [],
      feedback: null,
      branch: null,
      base_sha: null,
      head_sha: null,
      pr: {},
      automation: "issue-assigned",
      waiting_since: null,
      resume_state: null,
      revert_pending: null,
      created_at: t,
      updated_at: t,
      ...over,
    };
    this.runs.set(run.id, run);
    return run;
  }

  addStep(run: Run, over: Partial<Step> = {}): Step {
    const s: Step = {
      id: `${run.id}-s${run.state_seq}-t1`,
      run_id: run.id,
      state: run.state,
      state_seq: run.state_seq,
      try: 1,
      role: null,
      model: null,
      provider: "claude",
      status: "running",
      created_at: new Date(Date.now() + this.steps.size),
      started_at: new Date(),
      finished_at: null,
      outcome: null,
      error: null,
      sandbox_id: null,
      models_used: [],
      transcripts: [],
      evidence: [],
      ...over,
    };
    this.steps.set(s.id, s);
    return s;
  }

  async getRun(id: string): Promise<Run | null> {
    const r = this.runs.get(id);
    return r ? structuredClone(r) : null;
  }
  async getStep(id: string): Promise<Step | null> {
    const s = this.steps.get(id);
    return s ? structuredClone(s) : null;
  }
  async updateRun(id: string, fields: RunFields, events: Array<NewEvent> = []): Promise<void> {
    Object.assign(this.runs.get(id)!, structuredClone(fields));
    this.recordEvents(id, events);
  }
  /** As PgDb.updateStep: only a running step may be updated. */
  async updateStep(id: string, fields: StepFields): Promise<boolean> {
    const s = this.steps.get(id);
    if (!s || s.status !== "running") return false;
    Object.assign(s, structuredClone(fields));
    return true;
  }
  /** As PgDb.createStep: a pending step of the run's state and seq, unless the run moved on or a Revert is pending. */
  async createStep(
    run: Pick<Run, "id" | "state" | "state_seq">,
    role: string | null,
    model: string | null,
    tryNo: number,
    provider: AgentProvider,
  ): Promise<Step | null> {
    const r = this.runs.get(run.id);
    if (!r || r.state !== run.state || r.state_seq !== run.state_seq || r.revert_pending) return null;
    const id = `${run.id}-s${run.state_seq}-t${tryNo}`;
    const existing = this.steps.get(id);
    if (existing) return structuredClone(existing);
    const s: Step = {
      id,
      run_id: run.id,
      state: run.state,
      state_seq: run.state_seq,
      try: tryNo,
      role,
      model,
      provider,
      status: "pending",
      created_at: new Date(),
      started_at: null,
      finished_at: null,
      outcome: null,
      error: null,
      sandbox_id: null,
      models_used: [],
      transcripts: [],
      evidence: [],
    };
    this.steps.set(id, s);
    return structuredClone(s);
  }
  /** As PgDb.interruptStep: only a running or pending step. */
  async interruptStep(id: string, error: string): Promise<boolean> {
    const s = this.steps.get(id);
    if (!s || (s.status !== "running" && s.status !== "pending")) return false;
    Object.assign(s, { status: "interrupted", error, finished_at: new Date() });
    return true;
  }
  /** As PgDb.claimStep: a pending step becomes running, once. */
  async claimStep(id: string): Promise<boolean> {
    const s = this.steps.get(id);
    if (!s || s.status !== "pending") return false;
    Object.assign(s, { status: "running", started_at: new Date() });
    return true;
  }
  /** As PgDb.completeStep: only a running step takes an ending. */
  async completeStep(id: string, end: StepEnd): Promise<boolean> {
    const s = this.steps.get(id);
    if (!s || s.status !== "running") return false;
    Object.assign(s, structuredClone(end));
    return true;
  }
  async stepsForRun(runId: string): Promise<Array<Step>> {
    return [...this.steps.values()].flatMap((s) => (s.run_id === runId ? [structuredClone(s)] : []));
  }
  /** As PgDb: one row per (run, kind, subject), the first kept. */
  private recordEvents(runId: string, events: Array<NewEvent>): void {
    for (const e of events) {
      const id = eventId(runId, e.kind, e.subject);
      if (!this.outbox.some((x) => x.id === id))
        this.outbox.push({
          id,
          run_id: runId,
          kind: e.kind,
          payload: structuredClone(e.payload),
          created_at: new Date(),
          delivered_at: null,
          attempts: 0,
          last_error: null,
        });
    }
  }

  runStates = new Map<string, Array<RunState>>();
  async states(runId: string): Promise<Array<RunState>> {
    return structuredClone(this.runStates.get(runId) ?? []);
  }
  async eventsForRun(runId: string, kind: EventKind | null = null): Promise<Array<EventRow>> {
    return structuredClone(this.outbox.filter((e) => e.run_id === runId && (kind === null || e.kind === kind)));
  }
  async pendingEvents(factory: string, limit: number): Promise<Array<EventRow>> {
    return structuredClone(
      this.outbox
        .filter((e) => e.delivered_at === null && this.runs.get(e.run_id)?.factory === factory)
        .slice(0, limit),
    );
  }
  async markEventDelivered(id: string, at: Date): Promise<void> {
    const e = this.outbox.find((x) => x.id === id);
    if (e && e.delivered_at === null) e.delivered_at = at;
  }
  async markEventFailed(id: string, error: string): Promise<void> {
    const e = this.outbox.find((x) => x.id === id);
    if (e && e.delivered_at === null) Object.assign(e, { attempts: e.attempts + 1, last_error: error });
  }

  /** Schedule by "factory/stake". */
  schedules = new Map<string, Schedule & { reviewed_at: Date | null; content_hash: string | null }>();
  stakesAttached = new Set<string>();
  stakesScheduled = new Set<string>();
  attachments: Array<StakeAttachment> = [];
  async attachStakes(
    run: Pick<Run, "id" | "factory">,
    stakes: Array<AttachableStake>,
    scheduler: Pick<SchedulerSettings, "starting_ease_percent" | "stuck_threshold_lapses">,
    at: Date,
  ): Promise<Array<StakeAttachment>> {
    if (this.stakesAttached.has(run.id)) return this.attachmentsForRun(run.id);
    this.stakesAttached.add(run.id);
    for (const s of [...stakes].sort((a, b) => codepointCompare(a.name, b.name))) {
      const key = `${run.factory}/${s.name}`;
      const hash = s.content_hash;
      if (!this.schedules.has(key)) {
        this.schedules.set(key, {
          phase: "learning",
          step_index: 0,
          gap_days: 0,
          ease_percent: scheduler.starting_ease_percent,
          lapses: 0,
          due_at: at,
          reviewed_at: null,
          content_hash: hash,
        });
      }
      let schedule = this.schedules.get(key)!;
      if (schedule.content_hash !== hash) {
        if (schedule.content_hash !== null && schedule.lapses >= scheduler.stuck_threshold_lapses) {
          schedule = {
            phase: "learning",
            step_index: 0,
            gap_days: 0,
            ease_percent: scheduler.starting_ease_percent,
            lapses: 0,
            due_at: at,
            reviewed_at: null,
            content_hash: hash,
          };
          this.schedules.set(key, schedule);
        } else {
          schedule.content_hash = hash;
        }
      }
      if (schedule.lapses >= scheduler.stuck_threshold_lapses || schedule.due_at > at) continue;
      this.attachments.push({
        run_id: run.id,
        stake: s.name,
        kind: attachmentKind(schedule.phase),
        rule: s.rule,
        stake_check: s.check,
        grade: null,
        violation_count: null,
        cited_lines: null,
        reason: null,
        attached_at: at,
      });
    }
    return this.attachmentsForRun(run.id);
  }
  async scheduleStakes(
    run: Pick<Run, "id" | "state_seq">,
    at: Date,
    next: (schedule: Schedule, attachment: StakeAttachment) => Schedule,
  ): Promise<boolean> {
    const r = this.runs.get(run.id)!;
    if (r.state !== "OPEN_PR" || r.state_seq !== run.state_seq) return false;
    if (this.stakesScheduled.has(run.id)) return true;
    this.stakesScheduled.add(run.id);
    for (const a of await this.attachmentsForRun(run.id)) {
      const key = `${r.factory}/${a.stake}`;
      const old = this.schedules.get(key);
      if (old === undefined || (old.reviewed_at !== null && old.reviewed_at >= a.attached_at)) continue;
      const { reviewed_at: _, content_hash, ...schedule } = structuredClone(old);
      const s = next(schedule, a);
      if (s === schedule) continue;
      this.schedules.set(key, { ...s, reviewed_at: at, content_hash });
    }
    return true;
  }
  async attachmentsForRun(runId: string): Promise<Array<StakeAttachment>> {
    return this.attachments
      .filter((a) => a.run_id === runId)
      .sort((a, b) => (a.stake < b.stake ? -1 : 1))
      .map((a) => structuredClone(a));
  }

  async stakeSchedules(factory: string): Promise<Array<StakeScheduleRow>> {
    const prefix = `${factory}/`;
    const out: Array<StakeScheduleRow> = [];
    for (const [key, s] of this.schedules) {
      if (!key.startsWith(prefix)) continue;
      out.push(structuredClone({ factory, stake: key.slice(prefix.length), ...s }));
    }
    return out.sort((a, b) => (a.stake < b.stake ? -1 : a.stake > b.stake ? 1 : 0));
  }

  async stakeGradeHistory(factory: string): Promise<Array<StakeGradeEntry>> {
    const out: Array<StakeGradeEntry> = [];
    for (const a of this.attachments) {
      if (a.grade === null) continue;
      const r = this.runs.get(a.run_id);
      if (!r || r.factory !== factory) continue;
      out.push(
        structuredClone({
          run_id: a.run_id,
          stake: a.stake,
          issue_ref: r.issue_ref,
          ticket: r.ticket,
          grade: a.grade,
          violation_count: a.violation_count!,
          cited_lines: a.cited_lines ?? [],
          reason: a.reason!,
          attached_at: a.attached_at,
        }),
      );
    }
    return out.sort(
      (a, b) =>
        b.attached_at.getTime() - a.attached_at.getTime() ||
        (b.run_id < a.run_id ? -1 : b.run_id > a.run_id ? 1 : 0) ||
        (a.stake < b.stake ? -1 : a.stake > b.stake ? 1 : 0),
    );
  }

  async recordGrades(run: Pick<Run, "id" | "state_seq">, grades: Array<StakeGrade>): Promise<boolean> {
    const r = this.runs.get(run.id)!;
    if (r.state !== "GRADE" || r.state_seq !== run.state_seq) return false;
    for (const g of grades) {
      const a = this.attachments.find((x) => x.run_id === run.id && x.stake === g.stake && x.kind === "unaided");
      if (a)
        Object.assign(
          a,
          structuredClone({
            grade: g.grade,
            violation_count: g.violation_count,
            cited_lines: g.cited_lines,
            reason: g.reason,
          }),
        );
    }
    return true;
  }
  /** As PgDb.claimRevert: pin the claim when the run is still at fromSeq and no claim is pending. The state does not move. */
  async claimRevert(id: string, fromSeq: number, pending: RevertPending): Promise<boolean> {
    const r = this.runs.get(id);
    if (!r || r.state_seq !== fromSeq || r.revert_pending) return false;
    r.revert_pending = structuredClone(pending);
    return true;
  }
  /** As PgDb.finishRevert: clear the claim, make its move with head_sha set to the claimed sha, and record the event. */
  async finishRevert(id: string, token: string, event: NewEvent): Promise<boolean> {
    const r = this.runs.get(id);
    const p = r?.revert_pending;
    if (!r || !p || p.token !== token) return false;
    r.revert_pending = null;
    await this.transition(id, p.move.state, p.move.reason, p.move.attempt, {
      ...(structuredClone(p.move.fields) as RunFields),
      head_sha: p.sha,
    });
    this.recordEvents(id, [event]);
    return true;
  }
  async releaseRevert(id: string, token: string): Promise<void> {
    const r = this.runs.get(id);
    if (r?.revert_pending?.token === token) r.revert_pending = null;
  }
  async pendingReverts(factory: string): Promise<Array<Run>> {
    return [...this.runs.values()].flatMap((r) =>
      r.factory === factory && r.revert_pending ? [structuredClone(r)] : [],
    );
  }
  /** As PgDb.transition: every move bumps state_seq, and any move but OPEN_PR or DONE drops the run's grades. A pending Revert refuses every move. */
  async transition(
    id: string,
    state: string,
    reason: string | null = null,
    attempt: number | null = null,
    fields: RunFields = {},
    fromSeq?: number,
    events: Array<NewEvent> = [],
    rework: string | null = null,
  ): Promise<boolean> {
    const r = this.runs.get(id)!;
    if (fromSeq !== undefined && r.state_seq !== fromSeq) return false;
    if (r.revert_pending) return false;
    const baseline_sha = fields.head_sha !== undefined ? fields.head_sha : r.head_sha;
    const at = new Date();
    Object.assign(r, structuredClone(fields), { state, state_seq: r.state_seq + 1, state_entered_at: at });
    const list = this.runStates.get(id) ?? [];
    list.push({ state, at, reason, attempt, baseline_sha });
    this.runStates.set(id, list);
    if (state !== "OPEN_PR" && state !== "DONE") {
      for (const a of this.attachments.filter((x) => x.run_id === id))
        Object.assign(a, { grade: null, violation_count: null, cited_lines: null, reason: null });
    }
    if (rework !== null)
      this.reworkCounts.set(`${id}\u0000${rework}`, (this.reworkCounts.get(`${id}\u0000${rework}`) ?? 0) + 1);
    this.recordEvents(id, events);
    return true;
  }

  /** Send-backs per run and Stage, keyed by the run's ID and the Stage's, joined by a NUL. */
  reworkCounts = new Map<string, number>();
  async reworkCount(id: string, stage: string): Promise<number> {
    return this.reworkCounts.get(`${id}\u0000${stage}`) ?? 0;
  }

  lastHeartbeat: Date | null = null;
  downtime: Array<[Date, Date]> = [];
  async heartbeat(at: Date, gapS: number): Promise<void> {
    const prev = this.lastHeartbeat;
    if (prev && (at.getTime() - prev.getTime()) / 1000 > gapS) this.downtime.push([prev, at]);
    if (!prev || at > prev) this.lastHeartbeat = at;
  }
  async downtimeS(from: Date, to: Date): Promise<number> {
    let ms = 0;
    for (const [s, e] of this.downtime)
      ms += Math.max(0, Math.min(e.getTime(), to.getTime()) - Math.max(s.getTime(), from.getTime()));
    return ms / 1000;
  }

  asDb(): Db {
    return new Proxy(this as unknown as Db, {
      get(target, prop) {
        const v = (target as any)[prop];
        if (typeof v === "function") return v.bind(target);
        if (v !== undefined) return v;
        return () => {
          throw new Error(`MemDb: unexpected db.${String(prop)}`);
        };
      },
    });
  }
}
