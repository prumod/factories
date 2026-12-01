/**
 * OpenSandbox as the step tests fake it: each sandbox is a local directory that stands in for its filesystem root.
 * Commands run in `sh` with every /workspace path moved under that directory; the Claude command calls the agent
 * callback instead. Records every create, command and upload.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type {
  CommandResult,
  CreateSandbox,
  RestoreSandbox,
  RunOptions,
  SandboxClient,
  SandboxInfo,
} from "../../src/ctx.js";
import { tmp, walkFiles, writeIn } from "../fakes.js";

export interface AgentCall {
  skill: string;
  root: string;
  command: string;
  envs: Record<string, string>;
  sandbox: string;
}

/** What the fake Claude Code does in the sandbox: write files under call.root; returns its exit code. */
export type Agent = (call: AgentCall) => number | void;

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
  private counter = 0;

  constructor(public agent: Agent) {}

  /** A fresh sandbox, or, when `restoreFrom` names a snapshot, one with a copy of that snapshot's filesystem. */
  async create(opts: CreateSandbox): Promise<string> {
    this.created.push(opts);
    return this.#boot(opts);
  }

  /** A new sandbox: a copy of the snapshot's filesystem when `restoreFrom` is set, else empty; either way its workspace and home exist. */
  #boot(opts: RestoreSandbox): string {
    const id = `sb-${++this.counter}`;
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
      const info = { id, metadata: this.metadata.get(id) };
      return this.deleted.includes(info.id) ? [] : [info];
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
    const root = this.roots.get(id);
    if (!root) throw new Error(`no sandbox ${id}`);
    if (this.deleted.includes(id)) throw new Error(`sandbox ${id} was deleted`);
    return root;
  }

  async upload(id: string, path: string, data: Uint8Array): Promise<void> {
    this.uploads.push({ id, path, size: data.length });
    writeIn(this.root(id), path, "");
    writeFileSync(join(this.root(id), path), data);
  }

  async download(id: string, path: string): Promise<Buffer | null> {
    const file = join(this.root(id), path);
    return existsSync(file) && statSync(file).isFile() ? readFileSync(file) : null;
  }

  async run(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
    this.commands.push({ id, command, opts });
    for (const hook of this.before) {
      const replaced = hook(id, command);
      if (replaced) return replaced;
    }
    const root = this.root(id);
    const envs = opts.envs ?? {};
    if (command.startsWith("tar -xzf /workspace/.factory-input.tgz -C / ")) {
      // The real command also sets git's safe.directory globally: not on this host.
      const extract = spawnSync(
        "sh",
        [
          "-c",
          `tar -xzf workspace/.factory-input.tgz -C . --no-same-owner && rm -f workspace/.factory-input.tgz && mkdir -p workspace/.factory/evidence`,
        ],
        { cwd: root, encoding: "utf8" },
      );
      this.extracted.push(
        walkFiles(root)
          .map((file) => file.slice(root.length + 1))
          .sort(),
      );
      return { exitCode: extract.status ?? 1, stdout: extract.stdout, stderr: extract.stderr };
    }
    if (command.startsWith("unset ANTHROPIC_API_KEY;") || command.startsWith("cd /workspace/repo && agy -p ")) {
      const skill = /`([a-z]+)` step\. Follow the/.exec(command)?.[1] ?? "?";
      const code = this.agent({ skill, root, command, envs, sandbox: id }) ?? 0;
      return { exitCode: code, stdout: "", stderr: "" };
    }
    const local = command.replaceAll("/workspace", `${root}/workspace`);
    const ran = spawnSync("sh", ["-c", local], {
      cwd: join(root, "workspace"),
      env: { PATH: process.env.PATH, HOME: join(root, "home/agent"), ...envs },
      encoding: "utf8",
    });
    return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
  }

  cleanup(): void {
    for (const root of this.roots.values()) rmSync(root, { recursive: true, force: true });
    for (const dir of this.snapshotDirs.values()) rmSync(dir, { recursive: true, force: true });
  }
}
