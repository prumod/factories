/**
 * OpenSandbox as the step tests fake it: each sandbox is a local directory that stands in for its filesystem root.
 * Commands run in `sh` with every /workspace path moved under that directory; the Claude command calls the agent
 * callback instead. Records every create, command and upload.
 *
 * Commands reach the fake through the real OpenSandbox client (`src/opensandbox.ts`): the fake answers the HTTP
 * requests that client makes (the execd endpoint lookup and the command). A fault a hook injects (`faultHooks`) fails
 * the way a real server's would, and a dropped call is a connection that resets, so the client classifies it itself.
 */
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { constants } from "node:os";
import { Readable, Writable } from "node:stream";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { OpenSandbox, SandboxTransportError } from "../../src/opensandbox.js";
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

/** An HTTP request the fake server gets. `command` is the command the call is for (an endpoint lookup is for the command it precedes). */
export interface ServerRequest {
  kind: "endpoint" | "command";
  sandbox: string;
  command: string;
}

/** How the fake server answers a request instead of serving it: the connection fails, or the server answers an HTTP status. */
export type ServerFault = { unreachable: true } | { status: number; body?: string };

/** A Claude turn the fake pauses mid-run (`dropNextCall`, `holdNextTurn`). */
export interface AgentTurn {
  /** Resolves once the agent is running. */
  started: Promise<void>;
  /** Let the agent do its work and exit; resolves when the turn's shell has ended. */
  finish(): Promise<void>;
  /**
   * The turn's process dies inside the sandbox (an OOM kill, an execd restart) with the sandbox alive: no exit-code file,
   * and the agent never does its work. Resolves when the turn's shell has ended.
   */
  die(): Promise<void>;
  /**
   * Only the turn's wrapper dies (its shell, by its pid file): the agent it started goes on, blocked on its exit code and
   * never released, as a real agent outlives the shell that launched it. Resolves when the wrapper's shell has ended.
   */
  wrapperDies(): Promise<void>;
}

/** A pause the fake holds for a Claude turn: which turn it takes, and how the test lets the turn go on. */
interface Pause {
  /** The skill of the turn it takes; any turn when undefined. */
  skill: string | undefined;
  drop: boolean;
  released: Promise<void>;
  started: () => void;
  ended: () => void;
  /** The turn's shell, set when the turn takes the pause. */
  shell?: ChildProcess;
  /** The turn's pid file in the sandbox: the process it names is the turn's wrapper. */
  pidFile?: string;
  /** The turn was killed: its agent never does its work. */
  killed: boolean;
  /** Called when the turn's shell has exited (its pipes may stay open, held by an agent that outlived it). */
  exited: () => void;
}

/** SIGKILL a process group: its leader is `pid`, and every process started in the group goes too. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // the group is already gone
  }
}

/** Kill a turn's processes: its shell's group, and the group its pid file names (the turn's wrapper, and the agent it started). */
function killTurnProcesses(entry: { shell: ChildProcess; pidFile?: string }): void {
  entry.shell.kill("SIGKILL"); // marks the shell killed, so a turn waiting on its agent does not run the agent
  killGroup(entry.shell.pid);
  killGroup(pidIn(entry.pidFile));
}

/** The pid a file holds, or undefined when the file is missing or holds no pid. */
function pidIn(file: string | undefined): number | undefined {
  if (file === undefined || !existsSync(file)) return undefined;
  const pid = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** The pid file a turn's command writes first: `echo $$ > <path>.pid.tmp`, under the sandbox root. */
function turnPidFileOf(command: string, root: string): string | undefined {
  const match = /\/workspace\/(\.factory\/turns\/\S+?)\.pid\.tmp/.exec(command);
  return match ? join(root, "workspace", `${match[1]!}.pid`) : undefined;
}

/**
 * Claude Code in a fake sandbox: a program of its own, so a turn's shell runs it as a child process. It records its pid,
 * calls the agent through fd 3, and waits for the agent's exit code on fd 4.
 */
function installClaude(root: string, setsid: SetsidFlavor): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const program = [
    "#!/bin/sh",
    `echo $$ >> ${join(root, "home/agent/claude-pids")}`,
    "echo >&3",
    "read agent_status <&4",
    'exit "$agent_status"',
  ].join("\n");
  writeFileSync(join(bin, "claude"), `${program}\n`, { mode: 0o755 });
  if (setsid !== "util-linux")
    writeFileSync(join(bin, "setsid"), `#!/bin/sh\n${SETSID_STANDINS[setsid]}\n`, { mode: 0o755 });
}

/** The `setsid` a sandbox has: util-linux's (the default), a busybox one that refuses `-w`, or none. */
export type SetsidFlavor = "util-linux" | "busybox" | "missing";

const SETSID_STANDINS: Record<Exclude<SetsidFlavor, "util-linux">, string> = {
  busybox: "echo 'setsid: unrecognized option: w' >&2; exit 1",
  missing: "echo 'setsid: not found' >&2; exit 127",
};

/**
 * A stand-in for a sandbox's PID 1 (`tail -f /dev/null` in OpenSandbox), which never reaps: it adopts the orphans its turn
 * leaves (PR_SET_CHILD_SUBREAPER), runs the turn's shell, reports the shell's exit code on fd 5, then stays alive.
 */
const STAND_IN_INIT = [
  "import ctypes, os, signal, subprocess, sys",
  "ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0)",
  'turn = subprocess.Popen(["sh", "-c", sys.argv[1]], pass_fds=(3, 4))',
  String.raw`os.write(5, b"%d\n" % turn.wait())`,
  "while True:",
  "    signal.pause()",
].join("\n");

/** The exit code of a shell that has ended: a signal death is 128 plus the signal's number, as the shell reports it. */
function closeOf(shell: ChildProcess): Promise<{ exitCode: number }> {
  return new Promise((resolve) => {
    shell.once("close", (status, signal) => {
      resolve({ exitCode: status ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1) });
    });
  });
}

/** The exit code a stand-in reports on fd 5 (STAND_IN_INIT): Python reports a signal death as a negative code. */
function standInEnded(shell: ChildProcess): Promise<{ exitCode: number }> {
  // SAFETY: runClaudeTurn spawns the stand-in with six stdio entries, so entry 5 is its report pipe; it is then checked for a readable stream below.
  const report = (shell.stdio as Array<unknown>)[5];
  if (!(report instanceof Readable)) throw new Error("the stand-in's report pipe is not readable");
  return new Promise((resolve) => {
    let text = "";
    report.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end < 0) return;
      const code = Number(text.slice(0, end));
      resolve({ exitCode: code < 0 ? 128 - code : code });
    });
  });
}

/** The skill a step's prompt names. */
function skillOf(command: string): string {
  return /`([a-z]+)` step\. Follow the/.exec(command)?.[1] ?? "?";
}

const SERVER_URL = "http://sandboxes.test";
const EXECD_PATH = /^\/execd\/([^/]+)\/command$/;
const ENDPOINT_PATH = /^\/v1\/sandboxes\/([^/]+)\/endpoints\/\d+$/;

/** The body of a command call: the command and its environment, as OpenSandbox's client sends them. */
interface CommandBody {
  command: string;
  envs?: Record<string, string> | null;
}

function isCommandBody(value: unknown): value is CommandBody {
  return typeof value === "object" && value !== null && "command" in value && typeof value.command === "string";
}

/** The response a fault stands for. An unreachable server fails the request itself, as a refused connection does. */
function faultResponse(fault: ServerFault): Response {
  if ("unreachable" in fault) throw new TypeError("fetch failed");
  return new Response(fault.body ?? "", { status: fault.status });
}

/** A command's result as the execd event stream: its output, then the completion event with the exit code. */
function eventStream(result: CommandResult): Response {
  const events: Array<Record<string, unknown>> = [];
  if (result.stdout) events.push({ type: "stdout", text: result.stdout });
  if (result.stderr) events.push({ type: "stderr", text: result.stderr });
  events.push({ type: "execution_complete", exit_code: result.exitCode });
  return new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

/** A command's stream that resets while the command still runs: the body fails before any completion event. */
function droppedStream(): Response {
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      controller.error(new TypeError("terminated"));
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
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
  /** Hooks offered every HTTP request the fake server gets: a hook returns a fault to answer that request instead. */
  faultHooks: Array<(request: ServerRequest) => ServerFault | void> = [];
  /** Hooks offered each download: an error a hook returns fails that download, as a dropped connection does. */
  downloadFaults: Array<(path: string) => Error | undefined> = [];
  /** Hooks that replace the exit code a Claude turn's call reports, as OpenSandbox reports -1 for a call its timeout killed. */
  reportedCodes: Array<(command: string) => number | undefined> = [];
  /** The sandbox's `setsid`: util-linux's (the default), a busybox one that refuses `-w`, or none. */
  setsid: SetsidFlavor = "util-linux";
  /**
   * Each Claude turn runs under a stand-in for the sandbox's PID 1 (STAND_IN_INIT), which adopts the turn's orphans and never
   * reaps them: an agent killed after its wrapper died stays an unreaped zombie in its process group, as in a real sandbox.
   */
  leaveZombies = false;
  private counter = 0;
  /** The real client that runs commands here: it talks to this fake through `serve`. */
  private readonly client: OpenSandbox;
  /** The command the client is about to send: its endpoint lookup comes first, synchronously, so the lookup is for it. */
  private endpointCommand = "";
  /** A non-transport error a command raised inside the fake: `run` rethrows it as itself, not as the HTTP error that carried it. */
  private failures = new Map<string, unknown>();

  constructor(public agent: Agent) {
    this.client = new OpenSandbox(SERVER_URL, "fake-key", {
      fetch: (input, init) => this.serve(input, init),
    });
  }

  /** A fresh sandbox, or, when `restoreFrom` names a snapshot, one with a copy of that snapshot's filesystem. */
  async create(opts: CreateSandbox): Promise<string> {
    this.created.push(opts);
    return this.boot(opts);
  }

  /** A new sandbox: a copy of the snapshot's filesystem when `restoreFrom` is set, else empty; either way its workspace and home exist. */
  private boot(opts: RestoreSandbox): string {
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
    // Deleting a sandbox ends its processes, the agents that outlived their shells included.
    for (const entry of this.shells) if (entry.id === id) killTurnProcesses(entry);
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
    for (const hook of this.downloadFaults) {
      const fault = hook(path);
      if (fault) throw fault;
    }
    const file = join(this.root(id), path);
    return existsSync(file) && statSync(file).isFile() ? readFileSync(file) : null;
  }

  async run(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
    this.commands.push({ id, command, opts });
    this.endpointCommand = command;
    try {
      return await this.client.run(id, command, opts);
    } catch (error) {
      const raised = this.failures.get(id);
      this.failures.delete(id);
      throw raised ?? error;
    }
  }

  /** The HTTP server of the fake: the execd endpoint lookup and the command, as OpenSandbox's execd answers them. */
  private async serve(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const path = new URL(String(input)).pathname;
    const endpoint = ENDPOINT_PATH.exec(path);
    if (endpoint) return this.serveEndpoint(endpoint[1]!);
    const command = EXECD_PATH.exec(path);
    if (command) {
      const body: unknown = JSON.parse(String(init?.body));
      if (!isCommandBody(body)) return new Response("not a command call", { status: 400 });
      return this.serveCommand(command[1]!, body);
    }
    return new Response(`no route for ${path}`, { status: 599 });
  }

  private serveEndpoint(sandbox: string): Response {
    const fault = this.fault({ kind: "endpoint", sandbox, command: this.endpointCommand });
    if (fault) return faultResponse(fault);
    if (!this.roots.has(sandbox) || this.deleted.includes(sandbox)) return new Response("no sandbox", { status: 404 });
    return Response.json({ endpoint: `sandboxes.test/execd/${sandbox}`, headers: {} });
  }

  private async serveCommand(sandbox: string, body: CommandBody): Promise<Response> {
    const fault = this.fault({ kind: "command", sandbox, command: body.command });
    if (fault) return faultResponse(fault);
    try {
      const result = await this.execute(sandbox, body.command, { uid: 0, gid: 0, envs: body.envs });
      return eventStream(result);
    } catch (error) {
      // The call dropped, not the command: the stream resets while the command goes on (see runClaudeTurn).
      if (error instanceof SandboxTransportError) return droppedStream();
      this.failures.set(sandbox, error);
      return new Response(error instanceof Error ? error.message : String(error), { status: 500 });
    }
  }

  /** The exit code a hook makes a Claude turn's call report in place of the turn's own; undefined for the turn's own. */
  private reportedCode(command: string): number | undefined {
    for (const hook of this.reportedCodes) {
      const code = hook(command);
      if (code !== undefined) return code;
    }
    return undefined;
  }

  private fault(request: ServerRequest): ServerFault | undefined {
    for (const hook of this.faultHooks) {
      const fault = hook(request);
      if (fault) return fault;
    }
    return undefined;
  }

  private async execute(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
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
    if (command.startsWith("unset ANTHROPIC_API_KEY;")) return this.runClaudeTurn(id, command, root, envs);
    if (command.startsWith("cd /workspace/repo && agy -p ")) {
      const code = this.agent({ skill: skillOf(command), root, command, envs, sandbox: id }) ?? 0;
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

  /**
   * One Claude turn: the command's own shell runs for real (it writes the pid and exit-code files), and its `claude` is a
   * program of its own (`installClaude`) that calls the agent callback through fd 3. The shell leads its own process group,
   * as a sandbox's processes do, so a test can kill the turn's wrapper and leave the agent running. The turn goes on when
   * the call is dropped (`dropNextCall`) and ends only with the sandbox, or when a test kills it.
   */
  private runClaudeTurn(
    id: string,
    command: string,
    root: string,
    envs: Record<string, string>,
  ): Promise<CommandResult> {
    const local = command.replaceAll("/workspace", `${root}/workspace`);
    mkdirSync(join(root, "workspace/repo"), { recursive: true }); // the turn's shell starts there; a test that loaded no inputs has an empty one
    installClaude(root, this.setsid);
    const pidFile = turnPidFileOf(command, root);
    const options: SpawnOptions = {
      cwd: join(root, "workspace"),
      env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: join(root, "home/agent"), ...envs },
      detached: true,
    };
    const shell = this.leaveZombies
      ? spawn("python3", ["-c", STAND_IN_INIT, local], {
          ...options,
          stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"],
        })
      : spawn("sh", ["-c", local], { ...options, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] });
    const toAgent = shell.stdio[4];
    if (!(toAgent instanceof Writable)) throw new Error("the fake's agent pipe is not writable");
    toAgent.on("error", () => undefined); // the sandbox was deleted while the agent ran
    const out: Array<Buffer> = [];
    const err: Array<Buffer> = [];
    shell.stdout!.on("data", (chunk: Buffer) => void out.push(chunk));
    shell.stderr!.on("data", (chunk: Buffer) => void err.push(chunk));
    // A stand-in reports its shell's end itself: the pipes of a shell whose agent outlived it stay open, so `close` never comes.
    const finished = this.leaveZombies ? standInEnded(shell) : closeOf(shell);
    const ended = finished.then(() => undefined);
    // `close` waits for the pipes too, which an agent that outlived its shell still holds: the shell's exit is awaited instead.
    const exited = this.leaveZombies
      ? ended
      : new Promise<void>((resolve) => {
          shell.once("exit", () => resolve());
        });
    this.shells.push({ id, shell, ended, pidFile });
    const closed = finished.then(({ exitCode }) => ({
      exitCode: this.reportedCode(command) ?? exitCode,
      stdout: Buffer.concat(out).toString(),
      stderr: Buffer.concat(err).toString(),
    }));
    let dropCall!: (error: Error) => void;
    const dropped = new Promise<CommandResult>((_resolve, reject) => {
      dropCall = reject;
    });
    let failCall!: (error: unknown) => void;
    const crashed = new Promise<CommandResult>((_resolve, reject) => {
      failCall = reject;
    });
    shell.stdio[3]!.once("data", () => {
      void (async () => {
        try {
          const pause = this.takePause(skillOf(command));
          if (pause) {
            pause.shell = shell;
            pause.pidFile = pidFile;
            void ended.then(pause.ended);
            void exited.then(pause.exited);
            if (pause.drop) dropCall(new SandboxTransportError("connection reset"));
            pause.started();
            await pause.released;
          }
          if (pause?.killed || shell.exitCode !== null || shell.killed) return; // the turn was killed while the agent waited
          const code = this.agent({ skill: skillOf(command), root, command, envs, sandbox: id }) ?? 0;
          if (shell.exitCode === null && !shell.killed) toAgent.write(`${code}\n`);
        } catch (error) {
          shell.kill();
          failCall(error);
        }
      })();
    });
    return Promise.race([closed, dropped, crashed]);
  }

  /** Every Claude turn's shell, running or ended, and the pid file that names its wrapper. */
  private shells: Array<{ id: string; shell: ChildProcess; ended: Promise<void>; pidFile?: string }> = [];
  /** The pauses waiting for a Claude turn, in order: each is taken by the next turn of its skill. */
  private pauses: Array<Pause> = [];

  private takePause(skill: string): Pause | undefined {
    const index = this.pauses.findIndex((pause) => pause.skill === undefined || pause.skill === skill);
    return index < 0 ? undefined : this.pauses.splice(index, 1)[0];
  }

  /**
   * Drop the call of the next Claude turn while its agent is mid-run, as an OpenSandbox server restart or a network blip
   * does: the call's connection resets, and the agent goes on in the sandbox until `finish()`, which waits for that turn to end.
   */
  dropNextCall(): AgentTurn {
    return this.pauseNextTurn(true, undefined);
  }

  /**
   * Hold the agent of the next Claude turn (of `skill`, when given) mid-run, with its call still waiting: `started` resolves
   * once the agent is running, and the agent works and exits only on `finish()`. The Orchestrator that made the call may
   * die meanwhile; the agent goes on in the sandbox, as a real one does. Several holds wait in order, one per turn.
   */
  holdNextTurn(skill?: string): AgentTurn {
    return this.pauseNextTurn(false, skill);
  }

  private pauseNextTurn(drop: boolean, skill: string | undefined): AgentTurn {
    let release!: () => void;
    let started!: () => void;
    let ended!: () => void;
    let exited!: () => void;
    const turn = {
      started: new Promise<void>((resolve) => {
        started = resolve;
      }),
      ended: new Promise<void>((resolve) => {
        ended = resolve;
      }),
      exited: new Promise<void>((resolve) => {
        exited = resolve;
      }),
    };
    const pause: Pause = {
      skill,
      drop,
      released: new Promise<void>((resolve) => {
        release = resolve;
      }),
      started,
      ended,
      exited,
      killed: false,
    };
    this.pauses.push(pause);
    return {
      started: turn.started,
      finish: async () => {
        release();
        await turn.ended;
      },
      die: async () => {
        await turn.started;
        // Every process of the turn is killed: the wrapper and the agent it started.
        pause.killed = true;
        killGroup(pause.shell?.pid);
        killGroup(pidIn(pause.pidFile));
        release();
        await turn.ended;
      },
      wrapperDies: async () => {
        await turn.started;
        // Only the wrapper's process goes; the agent it started stays blocked on its exit code, never released.
        const wrapper = pidIn(pause.pidFile);
        if (wrapper === undefined) throw new Error("the turn has no wrapper pid to kill");
        process.kill(wrapper, "SIGKILL");
        await turn.exited;
      },
    };
  }

  cleanup(): void {
    for (const entry of this.shells) killTurnProcesses(entry);
    for (const root of this.roots.values()) rmSync(root, { recursive: true, force: true });
    for (const dir of this.snapshotDirs.values()) rmSync(dir, { recursive: true, force: true });
  }
}
