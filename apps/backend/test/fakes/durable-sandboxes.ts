/**
 * OpenSandbox as the dashboard E2E fakes it when a test restarts the Orchestrator (spec #282): a sandbox that outlives
 * the process that made it. Each sandbox is a directory under one state folder, and the state is the folder, so a second
 * server on the same folder lists the first one's sandboxes. A Claude turn is a real `sh` in its own process group
 * that runs a stand-in `claude` program, so SIGTERM or SIGKILL to the server leaves the agent running, as a real sandbox
 * would. `LocalSandboxes` keeps the agent in the server's own process; this fake cannot, and it has no snapshots.
 *
 * The stand-in `claude` waits for the file `agent-go` in the state folder (`releaseAgents`), then copies the canned
 * result of its step's skill (`agent-results/<skill>.json`, `cannedResult`) to the result file and exits.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { CommandResult, CreateSandbox, RunOptions, SandboxClient, SandboxInfo } from "../../src/ctx.js";

const RELEASE_FILE = "agent-go";
const RESULTS_DIR = "agent-results";
const PIDS_FILE = "pids";

/** The stand-in for the `claude` program: it holds until released, then leaves its step's canned result. */
const FAKE_CLAUDE = `#!/bin/sh
echo '{"type":"system","subtype":"init","model":"claude-e2e","session_id":"e2e-session"}'
while [ ! -f "$FAKE_CLAUDE_GO" ]; do sleep 0.1; done
canned="$FAKE_CLAUDE_RESULTS/$FAKE_CLAUDE_SKILL.json"
if [ ! -f "$canned" ]; then echo "no canned result for $FAKE_CLAUDE_SKILL" >&2; exit 1; fi
mkdir -p "$FAKE_CLAUDE_ROOT/workspace/.factory"
cp "$canned" "$FAKE_CLAUDE_ROOT/workspace/.factory/result.json"
echo '{"type":"result","is_error":false,"modelUsage":{"claude-e2e":{}}}'
`;

/** The skill a step's prompt names. */
function skillOf(command: string): string {
  return /`([a-z]+)` step\. Follow the/.exec(command)?.[1] ?? "?";
}

/** The folder a test harness writes to: the canned result of a skill. */
export function cannedResult(stateDir: string, skill: string, result: unknown): void {
  const dir = join(stateDir, RESULTS_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${skill}.json`), JSON.stringify(result));
}

/** Let every stand-in `claude`, running or started later, finish. */
export function releaseAgents(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, RELEASE_FILE), "");
}

/** Whether a Claude turn is running in any sandbox of `stateDir`: its pid file exists and the process is alive. */
export function agentRunning(stateDir: string): boolean {
  if (!existsSync(stateDir)) return false;
  for (const entry of readdirSync(stateDir, { withFileTypes: true })) {
    const sandbox = join(stateDir, entry.name);
    const turns = join(sandbox, "root", "workspace", ".factory", "turns");
    // A deleted sandbox's processes were ended by its delete, so a pid file left in it names nothing running.
    if (!entry.isDirectory() || existsSync(join(sandbox, "deleted")) || !existsSync(turns)) continue;
    for (const step of readdirSync(turns)) {
      for (const file of readdirSync(join(turns, step))) {
        if (!file.endsWith(".pid")) continue;
        try {
          const pid = Number(readFileSync(join(turns, step, file), "utf8"));
          // kill(0) would signal the caller's own process group: only a positive pid names a process of the sandbox.
          if (Number.isInteger(pid) && pid > 0) {
            process.kill(pid, 0);
            return true;
          }
        } catch {
          // not alive, or its file is gone
        }
      }
    }
  }
  return false;
}

/** End every process the sandboxes of `stateDir` started: a test's cleanup, since a stopped server leaves its agents running. */
export function killAgents(stateDir: string): void {
  if (!existsSync(stateDir)) return;
  for (const entry of readdirSync(stateDir, { withFileTypes: true })) {
    const pids = join(stateDir, entry.name, PIDS_FILE);
    if (entry.isDirectory() && existsSync(pids)) killGroups(pids);
  }
}

function killGroups(pidsFile: string): void {
  for (const line of readFileSync(pidsFile, "utf8").split("\n")) {
    const group = Number(line);
    if (!group) continue;
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

interface Meta {
  metadata: Record<string, string>;
  home: string;
}

function readMeta(file: string): Meta {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("metadata" in parsed) || !("home" in parsed))
    throw new Error(`${file} is not a sandbox's metadata`);
  const { metadata, home } = parsed;
  if (typeof home !== "string" || typeof metadata !== "object" || metadata === null)
    throw new Error(`${file} is not a sandbox's metadata`);
  return { metadata: Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, String(value)])), home };
}

export class DurableSandboxes implements SandboxClient {
  constructor(private readonly stateDir: string) {
    mkdirSync(join(stateDir, "bin"), { recursive: true });
    // Renamed over the old file: a turn that is starting reads a whole program, never one being rewritten.
    const claude = join(stateDir, "bin", "claude");
    const temporary = `${claude}.${process.pid}.tmp`;
    writeFileSync(temporary, FAKE_CLAUDE);
    chmodSync(temporary, 0o755);
    renameSync(temporary, claude);
  }

  private dir(id: string): string {
    return join(this.stateDir, id);
  }

  private root(id: string): string {
    if (!existsSync(join(this.dir(id), "meta.json"))) throw new Error(`no sandbox ${id}`);
    if (existsSync(join(this.dir(id), "deleted"))) throw new Error(`sandbox ${id} was deleted`);
    return join(this.dir(id), "root");
  }

  async create(opts: CreateSandbox): Promise<string> {
    const id = `sb-${randomUUID().slice(0, 8)}`;
    mkdirSync(join(this.dir(id), "root", "workspace"), { recursive: true });
    mkdirSync(join(this.dir(id), "root", opts.home), { recursive: true });
    const meta: Meta = { metadata: opts.metadata, home: opts.home };
    writeFileSync(join(this.dir(id), "meta.json"), JSON.stringify(meta));
    return id;
  }

  async list(): Promise<Array<SandboxInfo>> {
    if (!existsSync(this.stateDir)) return [];
    return readdirSync(this.stateDir, { withFileTypes: true }).flatMap((entry) => {
      const meta = join(this.stateDir, entry.name, "meta.json");
      if (!entry.isDirectory() || !existsSync(meta) || existsSync(join(this.stateDir, entry.name, "deleted")))
        return [];
      return [{ id: entry.name, metadata: readMeta(meta).metadata }];
    });
  }

  async delete(id: string): Promise<void> {
    if (!existsSync(join(this.dir(id), "meta.json"))) return;
    writeFileSync(join(this.dir(id), "deleted"), "");
    const pids = join(this.dir(id), PIDS_FILE);
    if (existsSync(pids)) killGroups(pids); // deleting a sandbox ends its processes
  }

  async snapshot(): Promise<string> {
    throw new Error("DurableSandboxes has no snapshots");
  }
  async restore(): Promise<string> {
    throw new Error("DurableSandboxes has no snapshots");
  }
  async deleteSnapshot(): Promise<void> {
    throw new Error("DurableSandboxes has no snapshots");
  }

  async upload(id: string, path: string, data: Uint8Array): Promise<void> {
    const file = join(this.root(id), path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  async download(id: string, path: string): Promise<Buffer | null> {
    const file = join(this.root(id), path);
    return existsSync(file) && statSync(file).isFile() ? readFileSync(file) : null;
  }

  async run(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
    const root = this.root(id);
    const meta = readMeta(join(this.dir(id), "meta.json"));
    const env = {
      PATH: `${join(this.stateDir, "bin")}:${process.env.PATH}`,
      HOME: join(root, meta.home),
      ...opts.envs,
    };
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
      return { exitCode: extract.status ?? 1, stdout: extract.stdout, stderr: extract.stderr };
    }
    const local = command.replaceAll("/workspace", `${root}/workspace`);
    if (command.startsWith("unset ANTHROPIC_API_KEY;")) return this.claudeTurn(id, root, local, command, env);
    const ran = spawnSync("sh", ["-c", local], { cwd: join(root, "workspace"), env, encoding: "utf8" });
    return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
  }

  /**
   * One Claude turn: the command's own shell, in a process group of its own with no pipe to this process, so it goes on
   * when this process stops. The call returns when the shell ends; a server that died is not there to see it.
   */
  private claudeTurn(
    id: string,
    root: string,
    local: string,
    command: string,
    env: Record<string, string | undefined>,
  ): Promise<CommandResult> {
    mkdirSync(join(root, "workspace", "repo"), { recursive: true });
    const shell = spawn("sh", ["-c", local], {
      cwd: join(root, "workspace"),
      detached: true,
      stdio: "ignore",
      env: {
        ...env,
        FAKE_CLAUDE_ROOT: root,
        FAKE_CLAUDE_GO: join(this.stateDir, RELEASE_FILE),
        FAKE_CLAUDE_RESULTS: join(this.stateDir, RESULTS_DIR),
        FAKE_CLAUDE_SKILL: skillOf(command),
      },
    });
    shell.unref();
    appendFileSync(join(this.dir(id), PIDS_FILE), `${shell.pid}\n`);
    return new Promise((resolve) => {
      shell.once("close", (status) => resolve({ exitCode: status ?? 1, stdout: "", stderr: "" }));
    });
  }

  /** Remove the state folder and end every agent. */
  cleanup(): void {
    killAgents(this.stateDir);
    rmSync(this.stateDir, { recursive: true, force: true });
  }
}
