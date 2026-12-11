import { SANDBOX_HOME } from "../../src/opensandbox.js";
/**
 * OpenSandbox as the step tests fake it: each sandbox is a local directory that stands in for its filesystem root.
 * Commands run in `sh` with every /workspace path moved under that directory; the Claude command calls the agent
 * callback instead. Records every create, command and upload.
 *
 * Commands reach the fake through the real OpenSandbox client (`src/opensandbox.ts`): the fake answers the HTTP
 * requests that client makes (the execd endpoint lookup, a command, a background command's status and its interrupt).
 * A fault a hook injects (`faultHooks`) fails the way a real server's would, so the client classifies it itself.
 * A background command's status lives in this object, not in the client that started it: a new Orchestrator reads it.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { OpenSandbox } from "../../src/opensandbox.js";
import type {
  CommandResult,
  CommandStatus,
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

/** An HTTP request the fake server gets. `command` is the command the call is for (an endpoint lookup is for the call it precedes). */
export interface ServerRequest {
  kind: "endpoint" | "command" | "status" | "interrupt";
  sandbox: string;
  command: string;
}

/**
 * How the fake server answers a request instead of serving it: the connection fails, the server answers an HTTP status,
 * or (`drop`) the connection resets after the server took the request, so a background command starts with no id returned.
 */
export type ServerFault = { unreachable: true } | { status: number; body?: string } | { drop: true };

/** A Claude turn the fake holds mid-run (`holdNextTurn`). */
export interface AgentTurn {
  /** Resolves once the agent is running. */
  started: Promise<void>;
  /** Let the agent do its work and exit; resolves when its command has ended. */
  finish(): Promise<void>;
  /** The agent's process dies inside the live sandbox (an OOM kill): its status is a signal's, and it never does its work. */
  die(): Promise<void>;
  /** The sandbox's server forgets the command (an execd restart): its status is unknown (HTTP 404), and the agent never works. */
  lose(): Promise<void>;
}

/** A hold the fake keeps for a Claude turn: which turn it takes, and how the test lets the turn go on. */
interface Hold {
  /** The skill of the turn it takes; any turn when undefined. */
  skill: string | undefined;
  released: Promise<void>;
  started: () => void;
  ended: () => void;
  /** The command the turn took, once it started. */
  command?: BackgroundCommand;
}

/** A background command as execd keeps it: its status, and whether it still may run its agent. */
interface BackgroundCommand {
  id: string;
  sandbox: string;
  command: string;
  status: CommandStatus;
  /** The server no longer knows it (`AgentTurn.lose`). */
  lost: boolean;
}

/** The skill a step's prompt names. */
function skillOf(command: string): string {
  return /`([a-z]+)` step\. Follow the/.exec(command)?.[1] ?? "?";
}

const SERVER_URL = "http://sandboxes.test";
const EXECD = /^\/execd\/([^/]+)(\/command(?:\/status\/([^/]+))?)$/;
const ENDPOINT_PATH = /^\/v1\/sandboxes\/([^/]+)\/endpoints\/\d+$/;
/** The Claude command (claude.command): its setup, then `exec claude ...` with its output redirected to two files. */
const CLAUDE_COMMAND = /^(.*?) && exec claude .* > (\S+) 2> (\S+)$/s;

/** The body of a command call: the command, its environment and whether it runs in the background, as OpenSandbox's client sends them. */
const commandBody = z.object({
  command: z.string(),
  envs: z.record(z.string(), z.string()).nullish(),
  background: z.boolean(),
});
type CommandBody = z.infer<typeof commandBody>;

/** The response a fault stands for. An unreachable server fails the request itself, as a refused connection does. */
function faultResponse(fault: ServerFault): Response {
  if ("unreachable" in fault) throw new TypeError("fetch failed");
  if ("drop" in fault) return droppedStream();
  return new Response(fault.body ?? "", { status: fault.status });
}

/** A stream of execd events, one per line. */
function buildEvents(list: Array<Record<string, unknown>>): Response {
  return new Response(list.map((event) => `${JSON.stringify(event)}\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

/** A command's result as the execd event stream: its output, then the completion event with the exit code. */
function buildEventStream(result: CommandResult): Response {
  const list: Array<Record<string, unknown>> = [];
  if (result.stdout) list.push({ type: "stdout", text: result.stdout });
  if (result.stderr) list.push({ type: "stderr", text: result.stderr });
  list.push({ type: "execution_complete", exit_code: result.exitCode });
  return buildEvents(list);
}

/** A stream that resets before its first event. */
function droppedStream(): Response {
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      controller.error(new TypeError("terminated"));
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

/** The status a command has once its exit code is known: execd adds an `error` for any code but 0. */
function exitedWith(exitCode: number): CommandStatus {
  return exitCode === 0 ? { running: false, exitCode } : { running: false, exitCode, error: `exit status ${exitCode}` };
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
  /** Every command sent, foreground or background. */
  commands: Array<{ id: string; command: string; opts: RunOptions }> = [];
  uploads: Array<{ id: string; path: string; size: number }> = [];
  /** Snapshots taken right after the inputs are extracted: every file's path relative to the root. */
  extracted: Array<Array<string>> = [];
  /** Hooks run before a command: return a result to replace it (a Claude command then ends with its exit code). */
  before: Array<(id: string, command: string) => CommandResult | void> = [];
  /** Hooks offered every HTTP request the fake server gets: a hook returns a fault to answer that request instead. */
  faultHooks: Array<(request: ServerRequest) => ServerFault | void> = [];
  /** Hooks offered each download: an error a hook returns fails that download, as a dropped connection does. */
  downloadFaults: Array<(path: string) => Error | undefined> = [];
  /** The ids of the background commands interrupted, in order. */
  interrupted: Array<string> = [];
  private counter = 0;
  private commandCounter = 0;
  /** The real client that runs commands here: it talks to this fake through `serve`. */
  private readonly client: OpenSandbox;
  /** The command of the call the client is about to make: its endpoint lookup comes first, synchronously, so the lookup is for it. */
  private endpointCommand = "";
  /** A non-transport error a command raised inside the fake: the client call rethrows it as itself, not as the HTTP error that carried it. */
  private failures = new Map<string, unknown>();
  private background = new Map<string, BackgroundCommand>();
  /** The holds waiting for a Claude turn, in order: each is taken by the next turn of its skill. */
  private holds: Array<Hold> = [];
  /** How many held agents run now, and who waits for the next of them to end (`nextTurnEnd`). */
  private heldRunning = 0;
  private turnEndWaiters: Array<() => void> = [];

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

  /** Deleting a sandbox ends its commands: an agent still held never does its work. */
  async delete(id: string): Promise<void> {
    this.deleted.push(id);
    for (const command of this.background.values()) {
      if (command.sandbox === id && command.status.running)
        command.status = { running: false, exitCode: -1, error: "signal: killed" };
    }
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

  run(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
    this.commands.push({ id, command, opts });
    return this.through(id, command, () => this.client.run(id, command, opts));
  }

  startCommand(id: string, command: string, opts: RunOptions): Promise<string> {
    this.commands.push({ id, command, opts });
    return this.through(id, command, () => this.client.startCommand(id, command, opts));
  }

  commandStatus(id: string, commandId: string, abortS?: number): Promise<CommandStatus | null> {
    return this.through(id, this.commandOf(commandId), () => this.client.commandStatus(id, commandId, abortS));
  }

  interruptCommand(id: string, commandId: string): Promise<void> {
    return this.through(id, this.commandOf(commandId), () => this.client.interruptCommand(id, commandId));
  }

  /** The command a background command's id names; "" for an id the fake never gave. */
  commandOf(commandId: string): string {
    return this.background.get(commandId)?.command ?? "";
  }

  /** A call of the real client for `command`; an error a command raised in the fake comes back as itself. */
  private async through<Value>(id: string, command: string, call: () => Promise<Value>): Promise<Value> {
    this.endpointCommand = command;
    try {
      return await call();
    } catch (error) {
      const raised = this.failures.get(id);
      this.failures.delete(id);
      throw raised ?? error;
    }
  }

  /** The HTTP server of the fake: the execd endpoint lookup, commands, and a background command's status and interrupt. */
  private async serve(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input));
    const endpoint = ENDPOINT_PATH.exec(url.pathname);
    if (endpoint) return this.serveEndpoint(endpoint[1]!);
    const execd = EXECD.exec(url.pathname);
    if (!execd) return new Response(`no route for ${url.pathname}`, { status: 599 });
    const sandbox = execd[1]!;
    if (execd[3] !== undefined) {
      const commandId = decodeURIComponent(execd[3]);
      const fault = this.fault({ kind: "status", sandbox, command: this.commandOf(commandId) });
      return fault ? faultResponse(fault) : this.serveStatus(commandId);
    }
    if (init?.method === "DELETE") {
      const commandId = url.searchParams.get("id") ?? "";
      const fault = this.fault({ kind: "interrupt", sandbox, command: this.commandOf(commandId) });
      return fault ? faultResponse(fault) : this.serveInterrupt(commandId);
    }
    const body = commandBody.safeParse(JSON.parse(String(init?.body)));
    if (!body.success) return new Response("not a command call", { status: 400 });
    const fault = this.fault({ kind: "command", sandbox, command: body.data.command });
    // A dropped background call drops after the server took it: the command starts, and its id never reaches the caller.
    if (fault && "drop" in fault && body.data.background) this.startBackground(sandbox, body.data);
    return fault ? faultResponse(fault) : this.serveCommand(sandbox, body.data);
  }

  private serveEndpoint(sandbox: string): Response {
    const fault = this.fault({ kind: "endpoint", sandbox, command: this.endpointCommand });
    if (fault) return faultResponse(fault);
    if (!this.roots.has(sandbox) || this.deleted.includes(sandbox)) return new Response("no sandbox", { status: 404 });
    return Response.json({ endpoint: `sandboxes.test/execd/${sandbox}`, headers: {} });
  }

  private serveCommand(sandbox: string, body: CommandBody): Response {
    if (body.background) return buildEvents([{ type: "init", text: this.startBackground(sandbox, body) }]);
    try {
      return buildEventStream(this.execute(sandbox, body.command, body.envs ?? {}));
    } catch (error) {
      this.failures.set(sandbox, error);
      return new Response("the command raised an error", { status: 500 });
    }
  }

  private serveStatus(commandId: string): Response {
    const command = this.background.get(commandId);
    if (!command || command.lost) return Response.json({ message: `command not found: ${commandId}` }, { status: 404 });
    const { running, exitCode, error } = command.status;
    return Response.json({
      id: commandId,
      running,
      ...(running ? {} : { exit_code: exitCode }),
      ...(error ? { error } : {}),
    });
  }

  /** As execd: an interrupt of a command that is not running is refused (HTTP 500), and its status stays. */
  private serveInterrupt(commandId: string): Response {
    const command = this.background.get(commandId);
    if (!command?.status.running) return new Response("command is not running", { status: 500 });
    this.interrupted.push(commandId);
    command.status = { running: false, exitCode: -1, error: "signal: terminated" };
    return new Response("", { status: 200 });
  }

  private fault(request: ServerRequest): ServerFault | undefined {
    for (const hook of this.faultHooks) {
      const fault = hook(request);
      if (fault) return fault;
    }
    return undefined;
  }

  /**
   * Start a background command; returns its id. The Claude command runs its setup in `sh`, truncates its output files as its
   * redirections do, then calls the agent: at once, or when a test releases the turn it holds (`holdNextTurn`).
   */
  private startBackground(sandbox: string, body: CommandBody): string {
    const id = `cmd-${++this.commandCounter}`;
    const command: BackgroundCommand = {
      id,
      sandbox,
      command: body.command,
      status: { running: true, exitCode: null },
      lost: false,
    };
    this.background.set(id, command);
    const replaced = this.replaced(sandbox, body.command);
    const claude = CLAUDE_COMMAND.exec(body.command);
    if (replaced) command.status = exitedWith(replaced.exitCode);
    else if (!claude) throw new Error(`the fake runs only Claude in the background, not: ${body.command}`);
    else {
      const root = this.root(sandbox);
      const local = (path: string) => path.replaceAll("/workspace", `${root}/workspace`);
      mkdirSync(join(root, "workspace/repo"), { recursive: true }); // a test that loaded no inputs has an empty one
      const setup = spawnSync("sh", ["-c", local(claude[1]!)], { cwd: join(root, "workspace"), encoding: "utf8" });
      if (setup.status !== 0) command.status = exitedWith(setup.status ?? 1);
      else {
        for (const output of [claude[2]!, claude[3]!]) writeIn(root, output, "");
        const call: AgentCall = {
          skill: skillOf(body.command),
          root,
          command: body.command,
          envs: body.envs ?? {},
          sandbox,
        };
        const hold = this.takeHold(call.skill);
        if (hold) void this.runHeld(command, call, hold);
        else this.runAgent(command, call);
      }
    }
    return id;
  }

  private async runHeld(command: BackgroundCommand, call: AgentCall, hold: Hold): Promise<void> {
    hold.command = command;
    this.heldRunning += 1;
    hold.started();
    await hold.released;
    if (command.status.running && !command.lost) this.runAgent(command, call);
    this.heldRunning -= 1;
    for (const resolve of this.turnEndWaiters.splice(0)) resolve();
    hold.ended();
  }

  /**
   * Resolves when the next held agent ends (finished, died or lost), or at once when none runs: a test clock's sleep that
   * waits for it keeps an Orchestrator waiting on a held agent from spending the step's time while the test acts.
   */
  nextTurnEnd(): Promise<void> {
    if (this.heldRunning === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.turnEndWaiters.push(resolve);
    });
  }

  private runAgent(command: BackgroundCommand, call: AgentCall): void {
    try {
      command.status = exitedWith(this.agent(call) ?? 0);
    } catch (error) {
      // The fake's own failure (a test's agent threw): the next call on the sandbox raises it.
      this.failures.set(command.sandbox, error);
      command.status = exitedWith(1);
    }
  }

  /** The result a `before` hook gives a command in place of its own; undefined when no hook replaces it. */
  private replaced(id: string, command: string): CommandResult | undefined {
    for (const hook of this.before) {
      const result = hook(id, command);
      if (result) return result;
    }
    return undefined;
  }

  private execute(id: string, command: string, envs: Record<string, string>): CommandResult {
    const replaced = this.replaced(id, command);
    if (replaced) return replaced;
    const root = this.root(id);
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
    if (command.startsWith("cd /workspace/repo && agy -p ")) {
      const code = this.agent({ skill: skillOf(command), root, command, envs, sandbox: id }) ?? 0;
      return { exitCode: code, stdout: "", stderr: "" };
    }
    const local = command
      .replaceAll("/workspace", `${root}/workspace`)
      .replaceAll(SANDBOX_HOME, `${root}${SANDBOX_HOME}`);
    const ran = spawnSync("sh", ["-c", local], {
      cwd: join(root, "workspace"),
      env: { PATH: process.env.PATH, HOME: join(root, "home/agent"), ...envs },
      encoding: "utf8",
    });
    return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
  }

  private takeHold(skill: string): Hold | undefined {
    const index = this.holds.findIndex((hold) => hold.skill === undefined || hold.skill === skill);
    return index < 0 ? undefined : this.holds.splice(index, 1)[0];
  }

  /**
   * Hold the agent of the next Claude turn (of `skill`, when given) mid-run: `started` resolves once the agent is running,
   * and the agent works and exits only on `finish()`. The Orchestrator that started it may die meanwhile; the agent goes on
   * in the sandbox, as a real one does. Several holds wait in order, one per turn.
   */
  holdNextTurn(skill?: string): AgentTurn {
    let release!: () => void;
    let started!: () => void;
    let ended!: () => void;
    const turn = {
      started: new Promise<void>((resolve) => {
        started = resolve;
      }),
      ended: new Promise<void>((resolve) => {
        ended = resolve;
      }),
    };
    const hold: Hold = {
      skill,
      released: new Promise<void>((resolve) => {
        release = resolve;
      }),
      started,
      ended,
    };
    this.holds.push(hold);
    const end = async (change: (command: BackgroundCommand) => void): Promise<void> => {
      await turn.started;
      change(hold.command!);
      release();
      await turn.ended;
    };
    return {
      started: turn.started,
      finish: () => end(() => undefined),
      die: () =>
        end((command) => {
          command.status = { running: false, exitCode: -1, error: "signal: killed" };
        }),
      lose: () =>
        end((command) => {
          command.lost = true;
        }),
    };
  }

  cleanup(): void {
    for (const hold of this.holds.splice(0)) hold.ended();
    for (const resolve of this.turnEndWaiters.splice(0)) resolve();
    for (const root of this.roots.values()) rmSync(root, { recursive: true, force: true });
    for (const dir of this.snapshotDirs.values()) rmSync(dir, { recursive: true, force: true });
  }
}
