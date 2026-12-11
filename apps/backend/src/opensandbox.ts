/**
 * OpenSandbox client: one fresh sandbox per agent step, destroyed afterwards (orchestrator/opensandbox.py).
 *
 * Uses the lifecycle API (server) and the execd API (inside the sandbox, reached
 * through the server proxy). Specs: OpenSandbox specs/sandbox-lifecycle.yml and
 * specs/execd-api.yaml, release-1.2.0.
 */
import { z } from "zod";

import type {
  CommandResult,
  CommandStatus,
  CreateSandbox,
  RestoreSandbox,
  RunOptions,
  SandboxClient,
  SandboxInfo,
} from "./ctx.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.sandbox");

export const EXECD_PORT = 44_772;
// The factory's own agent tools (Claude Code, the screenshot helper, git, curl), mounted
// read-only into every sandbox on top of whatever image the runner names. Last on PATH,
// so the runner image's own tools win.
export const TOOLS_DIR = "/opt/factory-tools";
export const SANDBOX_HOME = "/home/agent";
export const SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:" + TOOLS_DIR + "/bin";

export class SandboxError extends Error {
  override name = "SandboxError";
}

/**
 * A command call that dropped after the command was sent: the connection reset, the call timed out, or the stream
 * ended without a completion event. The command may still be running in the sandbox. A non-zero exit code is not one.
 */
export class SandboxTransportError extends SandboxError {
  override name = "SandboxTransportError";
}

/**
 * A command call the server could not take: its connection failed, its lookup timed out, or it answered 502, 503 or
 * 504 (restarting, or a proxy that is down). The command was not sent, so it is not running in the sandbox.
 */
export class SandboxUnreachableError extends SandboxError {
  override name = "SandboxUnreachableError";
}

/** An HTTP error answer of the server, with its status. */
class SandboxStatusError extends SandboxError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const UNREACHABLE_STATUSES = new Set([502, 503, 504]);

/** GET /command/status/{id}: `exit_code` and `finished_at` once the command ended, `error` when it did not exit 0. */
const commandStatusBody = z.object({
  running: z.boolean(),
  exit_code: z.number().int().nullish(),
  error: z.string().nullish(),
});

function errorText(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return (error instanceof Error ? error.message : String(error)) + cause;
}

/** Python's s[:n] by code points. */
function head(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

/** The request body of POST /sandboxes: image, sandbox user dirs, limits, env and the egress allowlist. */
export function sandboxSpec(opts: CreateSandbox, toolsVolume: string | null = null): Record<string, unknown> {
  // A create names the image, or the snapshot to restore when the caller sets restoreFrom.
  const source = opts.restoreFrom ? { snapshotId: opts.restoreFrom } : { image: { uri: opts.image } };
  return { ...source, ...startSpec(opts, toolsVolume) };
}

/**
 * The request body of POST /sandboxes that restores a snapshot. It names no image: the snapshot holds the filesystem
 * and the image it was taken from. The other fields are the create spec's, so a restored sandbox has the same volume,
 * egress allowlist and create-time environment.
 */
export function restoreSpec(
  opts: RestoreSandbox,
  toolsVolume: string | null,
  snapshotId: string,
): Record<string, unknown> {
  return { snapshotId, ...startSpec(opts, toolsVolume) };
}

/** The body fields a create and a restore share. */
function startSpec(opts: RestoreSandbox, toolsVolume: string | null): Record<string, unknown> {
  const uid = Math.trunc(opts.uid);
  const gid = Math.trunc(opts.gid);
  // The container's own user (root in most images) only prepares the directories
  // the non-root sandbox user writes; every command then runs as uid:gid.
  const prepare = `mkdir -p /workspace ${opts.home} && chown ${uid}:${gid} /workspace ${opts.home} || true; exec tail -f /dev/null`;
  const body: Record<string, unknown> = {
    entrypoint: ["sh", "-c", prepare],
    timeout: Math.max(60, Math.trunc(opts.timeoutS)),
    resourceLimits: { cpu: opts.cpu, memory: opts.memory },
    env: { PATH: SANDBOX_PATH, HOME: opts.home, ...opts.env },
    metadata: opts.metadata,
    networkPolicy: {
      defaultAction: "deny",
      egress: opts.egressAllow.map((host) => ({ action: "allow", target: host })),
    },
  };
  if (toolsVolume) {
    body.volumes = [
      {
        name: "factory-tools",
        mountPath: TOOLS_DIR,
        readOnly: true,
        pvc: { claimName: toolsVolume, createIfNotExists: false },
      },
    ];
  }
  return body;
}

export interface OpenSandboxOptions {
  toolsVolume?: string | null;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /**
   * How long create() waits for the sandbox: for the create request, which the server
   * answers only after pulling the image, then for Running and for execd (default 300 s).
   */
  readyTimeoutS?: number;
  /** How long any other request may take (default 60 s). */
  requestTimeoutS?: number;
}

interface Execd {
  base: string;
  headers: Record<string, string>;
}

/** Python's json.loads of one event line: an object, else null. */
function parseEvent(line: string): Record<string, any> | null {
  try {
    const v = JSON.parse(line);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export class OpenSandbox implements SandboxClient {
  readonly baseUrl: string;
  readonly toolsVolume: string | null;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #readyTimeoutS: number;
  readonly #requestTimeoutMs: number;

  constructor(baseUrl: string, apiKey: string, opts: OpenSandboxOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.#apiKey = apiKey;
    this.toolsVolume = opts.toolsVolume ?? null;
    this.#fetch = opts.fetch ?? fetch;
    this.#sleep =
      opts.sleep ??
      ((ms) =>
        new Promise((r) => {
          setTimeout(r, ms);
        }));
    this.#readyTimeoutS = opts.readyTimeoutS ?? 300;
    this.#requestTimeoutMs = (opts.requestTimeoutS ?? 60) * 1000;
  }

  #api(
    method: string,
    path: string,
    opts: { json?: unknown; params?: Record<string, string | number>; timeoutMs?: number } = {},
  ): Promise<Response> {
    const url = new URL(this.baseUrl + "/v1" + path);
    for (const [k, v] of Object.entries(opts.params ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { "OPEN-SANDBOX-API-KEY": this.#apiKey };
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    return this.#fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? this.#requestTimeoutMs),
    });
  }

  // ---- lifecycle ----

  async create(opts: CreateSandbox): Promise<string> {
    return this.#start(sandboxSpec(opts, this.toolsVolume), "create sandbox");
  }

  async restore(snapshotId: string, opts: RestoreSandbox): Promise<string> {
    return this.#start(restoreSpec(opts, this.toolsVolume, snapshotId), "restore sandbox");
  }

  /** POST /sandboxes, then waits for Running. The server answers only once the image is pulled, which on a cold host takes minutes. */
  async #start(body: Record<string, unknown>, what: string): Promise<string> {
    const r = await this.#api("POST", "/sandboxes", { json: body, timeoutMs: this.#readyTimeoutS * 1000 });
    if (![200, 201, 202].includes(r.status)) {
      throw new SandboxError(`${what}: HTTP ${r.status}: ${head(await r.text(), 500)}`);
    }
    const sid: string = (await r.json()).id;
    await this.waitRunning(sid);
    return sid;
  }

  async waitRunning(sid: string, timeoutS = this.#readyTimeoutS): Promise<void> {
    const deadline = Date.now() + timeoutS * 1000;
    let state = "?";
    let running = false;
    while (Date.now() < deadline) {
      const r = await this.#api("GET", `/sandboxes/${sid}`);
      if (r.status === 200) {
        const status = (await r.json()).status ?? {};
        state = status.state ?? "?";
        if (state === "Running") {
          running = true;
          break;
        }
        if (["Failed", "Terminated", "Stopped"].includes(state)) {
          throw new SandboxError(`sandbox ${sid} ${state}: ${status.reason ?? "None"} ${status.message ?? "None"}`);
        }
      } else {
        await r.body?.cancel();
      }
      await this.#sleep(2000);
    }
    if (!running) throw new SandboxError(`sandbox ${sid} not running after ${timeoutS}s (state ${state})`);
    // execd answers once the sandbox is ready for commands.
    while (Date.now() < deadline) {
      try {
        const ex = await this.#execd(sid);
        const p = await this.#fetch(ex.base + "/ping", {
          headers: ex.headers,
          signal: AbortSignal.timeout(this.#requestTimeoutMs),
        });
        await p.body?.cancel();
        if (p.status === 200) return;
      } catch (error) {
        if (error instanceof SandboxError) throw error;
        // a transport error: execd is not up yet
      }
      await this.#sleep(2000);
    }
    throw new SandboxError(`sandbox ${sid}: execd did not answer within ${timeoutS}s`);
  }

  async delete(sid: string): Promise<void> {
    try {
      const r = await this.#api("DELETE", `/sandboxes/${sid}`);
      await r.body?.cancel();
      if (![200, 202, 204, 404].includes(r.status)) log.warning(`delete sandbox ${sid}: HTTP ${r.status}`);
    } catch (error) {
      log.warning(`delete sandbox ${sid}: ${error instanceof Error ? error.name : "Error"}`);
    }
  }

  // ---- snapshots: a wait releases its sandbox and restores it later (docs/adr/0002-waits-snapshot-the-sandbox.md) ----

  async snapshot(sid: string): Promise<string> {
    const r = await this.#api("POST", `/sandboxes/${sid}/snapshots`, {
      json: {},
      timeoutMs: this.#readyTimeoutS * 1000,
    });
    if (![200, 201, 202].includes(r.status)) {
      throw new SandboxError(`snapshot sandbox ${sid}: HTTP ${r.status}: ${head(await r.text(), 500)}`);
    }
    const id: string = (await r.json()).id;
    await this.#waitSnapshotReady(id);
    return id;
  }

  /** Polls the snapshot until it is Ready. A Failed or Deleting snapshot, or one not Ready in time, is an error. */
  async #waitSnapshotReady(id: string): Promise<void> {
    const deadline = Date.now() + this.#readyTimeoutS * 1000;
    let state = "?";
    while (Date.now() < deadline) {
      const r = await this.#api("GET", `/snapshots/${id}`);
      if (r.status === 200) {
        const status = (await r.json()).status ?? {};
        state = status.state ?? "?";
        if (state === "Ready") return;
        if (state === "Failed" || state === "Deleting") {
          throw new SandboxError(`snapshot ${id} ${state}: ${status.reason ?? "None"} ${status.message ?? "None"}`);
        }
      } else {
        await r.body?.cancel();
      }
      await this.#sleep(2000);
    }
    throw new SandboxError(`snapshot ${id} not ready after ${this.#readyTimeoutS}s (state ${state})`);
  }

  /** A snapshot already gone is fine. Durable release requests use strict mode to retry other failures. */
  async deleteSnapshot(snapshotId: string, strict = false): Promise<void> {
    try {
      const r = await this.#api("DELETE", `/snapshots/${snapshotId}`);
      await r.body?.cancel();
      if (![200, 202, 204, 404].includes(r.status)) {
        if (strict) throw new SandboxError(`delete snapshot ${snapshotId}: HTTP ${r.status}`);
        log.warning(`delete snapshot ${snapshotId}: HTTP ${r.status}`);
      }
    } catch (error) {
      if (strict) throw error;
      log.warning(`delete snapshot ${snapshotId}: ${error instanceof Error ? error.name : "Error"}`);
    }
  }

  async list(): Promise<Array<SandboxInfo>> {
    const out: Array<SandboxInfo> = [];
    for (let page = 1; ; page++) {
      const r = await this.#api("GET", "/sandboxes", { params: { page, pageSize: 100 } });
      if (r.status !== 200) {
        await r.body?.cancel();
        throw new SandboxError(`list sandboxes: HTTP ${r.status}`);
      }
      const data = await r.json();
      out.push(...(data.items ?? []));
      if (!data.pagination?.hasNextPage) return out;
    }
  }

  // ---- execd ----

  async #execd(sid: string): Promise<Execd> {
    const r = await this.#api("GET", `/sandboxes/${sid}/endpoints/${EXECD_PORT}`, {
      params: { use_server_proxy: "true" },
    });
    if (r.status !== 200)
      throw new SandboxStatusError(
        `execd endpoint for ${sid}: HTTP ${r.status}: ${head(await r.text().catch(() => ""), 300)}`,
        r.status,
      );
    const ep = await r.json();
    // The proxy URL names the server by the host it saw; keep our own base URL
    // and take only the path, so this works from any container on the network.
    const endpoint: string = ep.endpoint;
    const path = new URL(endpoint.includes("://") ? endpoint : "http://" + endpoint).pathname.replace(/\/$/, "");
    return { base: this.baseUrl + path, headers: ep.headers || {} };
  }

  /**
   * The execd endpoint of a command call. A lookup that fails before the server answers, or that the server answers with
   * 502, 503 or 504, means the command was not sent: SandboxUnreachableError. Any other answer (404: the sandbox is gone)
   * stays an error of its own.
   */
  private async commandEndpoint(sid: string): Promise<Execd> {
    try {
      return await this.#execd(sid);
    } catch (error) {
      if (error instanceof SandboxStatusError && !UNREACHABLE_STATUSES.has(error.status)) throw error;
      const message =
        error instanceof SandboxStatusError
          ? error.message
          : `execd endpoint for ${sid} unreachable: ${errorText(error)}`;
      throw new SandboxUnreachableError(message);
    }
  }

  /**
   * Run a command in the sandbox and wait for it. A call the server cannot take throws SandboxUnreachableError (the command
   * was not sent). A call that drops after the command was sent throws SandboxTransportError, including one that times out.
   */
  async run(sid: string, command: string, opts: RunOptions): Promise<CommandResult> {
    const ex = await this.commandEndpoint(sid);
    try {
      return await this.runCommand(ex, command, opts);
    } catch (error) {
      // An HTTP error or a non-zero exit is the server's own answer; anything else is a call that dropped.
      if (error instanceof SandboxError) throw error;
      throw new SandboxTransportError(`command call dropped: ${errorText(error)}`);
    }
  }

  private async runCommand(ex: Execd, command: string, opts: RunOptions): Promise<CommandResult> {
    const timeoutS = opts.timeoutS ?? 600;
    const body = {
      command,
      cwd: opts.cwd ?? "/workspace",
      background: false,
      timeout: Math.trunc(timeoutS * 1000),
      uid: opts.uid,
      gid: opts.gid,
      envs: opts.envs || {},
    };
    const r = await this.#fetch(ex.base + "/command", {
      method: "POST",
      headers: { ...ex.headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // Whole milliseconds: AbortSignal.timeout throws on a fraction, before the request is sent. A bound from the step's
      // time left (867.959 s) is seldom whole once multiplied in floating point.
      signal: AbortSignal.timeout(Math.trunc((opts.abortS ?? timeoutS + 120) * 1000)),
    });
    if (r.status !== 200) {
      const detail = `run command: HTTP ${r.status}: ${head(await r.text().catch(() => ""), 300)}`;
      // The server could not take the command (restarting, or a proxy that is down): it was not sent, as a failed lookup says.
      if (UNREACHABLE_STATUSES.has(r.status)) throw new SandboxUnreachableError(detail);
      throw new SandboxError(detail);
    }
    const out: Array<string> = [];
    const err: Array<string> = [];
    let code: number | null = null;
    const onLine = (raw: string): void => {
      let line = raw.trim();
      if (line.startsWith("data:")) line = line.slice(5).trim();
      if (!line || !line.startsWith("{")) return;
      const ev = parseEvent(line);
      if (ev === null) return;
      const t = ev.type;
      if (t === "stdout") out.push(ev.text ?? "");
      else if (t === "stderr") err.push(ev.text ?? "");
      else if (t === "error") {
        const e = ev.error || {};
        code = e.exit_code ?? null;
        if (code === null) {
          const v = String(e.evalue ?? "").trim();
          if (/^[+-]?\d+$/.test(v)) code = Number.parseInt(v, 10);
          else {
            err.push(`${e.ename ?? "error"}: ${e.evalue ?? ""}\n`);
            code = 127;
          }
        }
      } else if (t === "execution_complete") {
        if (code === null) code = ev.exit_code ?? 0;
      }
    };
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body ?? []) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.search(/\r\n|\r|\n/)) >= 0) {
        const sep = buf.startsWith("\r\n", i) ? 2 : 1;
        onLine(buf.slice(0, i));
        buf = buf.slice(i + sep);
      }
    }
    buf += decoder.decode();
    if (buf) onLine(buf);
    if (code === null) throw new SandboxTransportError("command stream ended without completion event");
    return { exitCode: Math.trunc(Number(code)), stdout: out.join(""), stderr: err.join("") };
  }

  /**
   * Start a command in the background and return its id, the text of the stream's `init` event, as soon as the server sends
   * it; the command goes on without the caller. Errors are classified as `run` classifies them. A call that drops before the
   * id arrives throws SandboxTransportError: the command may be running, and its id is not known.
   */
  async startCommand(sid: string, command: string, opts: RunOptions): Promise<string> {
    const ex = await this.commandEndpoint(sid);
    try {
      const r = await this.#fetch(ex.base + "/command", {
        method: "POST",
        headers: { ...ex.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          command,
          cwd: opts.cwd ?? "/workspace",
          background: true,
          timeout: Math.trunc((opts.timeoutS ?? 600) * 1000),
          uid: opts.uid,
          gid: opts.gid,
          envs: opts.envs || {},
        }),
        signal: AbortSignal.timeout(this.#requestTimeoutMs),
      });
      await this.ensureAnswered(r, "start command");
      const id = await this.initId(r);
      if (id === null) throw new SandboxTransportError("command stream ended before the command's id");
      return id;
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      throw new SandboxTransportError(`start command call dropped: ${errorText(error)}`);
    }
  }

  /**
   * The text of the stream's first `init` event; the rest of the stream is not read. Null when the stream ends without one.
   * Ending the read never discards an id already parsed: a cancel that fails is ignored.
   */
  private async initId(r: Response): Promise<string | null> {
    const reader = r.body?.getReader();
    if (reader === undefined) return null;
    const decoder = new TextDecoder();
    const initIn = (line: string): string | null => {
      const ev = parseEvent(
        line
          .trim()
          .replace(/^data:/, "")
          .trim(),
      );
      return ev?.type === "init" && typeof ev.text === "string" && ev.text !== "" ? ev.text : null;
    };
    let buf = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        buf += decoder.decode(chunk.done ? undefined : chunk.value, { stream: !chunk.done });
        let i: number;
        while ((i = buf.search(/\r\n|\r|\n/)) >= 0) {
          const sep = buf.startsWith("\r\n", i) ? 2 : 1;
          const id = initIn(buf.slice(0, i));
          if (id !== null) return id;
          buf = buf.slice(i + sep);
        }
        if (chunk.done) return initIn(buf);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  /**
   * A background command's status; null when the server does not know the id (HTTP 404). `abortS` bounds the call (default:
   * the request timeout). Errors are classified as `run` classifies them; a status read changes nothing in the sandbox.
   */
  async commandStatus(sid: string, id: string, abortS?: number): Promise<CommandStatus | null> {
    const ex = await this.commandEndpoint(sid);
    try {
      const r = await this.#fetch(`${ex.base}/command/status/${encodeURIComponent(id)}`, {
        headers: ex.headers,
        signal: AbortSignal.timeout(abortS === undefined ? this.#requestTimeoutMs : Math.trunc(abortS * 1000)),
      });
      if (r.status === 404) {
        await r.body?.cancel();
        return null;
      }
      await this.ensureAnswered(r, `command status ${id}`);
      const status = commandStatusBody.safeParse(await r.json());
      if (!status.success)
        throw new SandboxError(`command status ${id}: an answer of an unknown shape: ${status.error.message}`);
      return {
        running: status.data.running,
        exitCode: status.data.exit_code ?? null,
        ...(status.data.error ? { error: status.data.error } : {}),
      };
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      throw new SandboxTransportError(`command status call dropped: ${errorText(error)}`);
    }
  }

  /**
   * Interrupt a background command and the processes it started. HTTP 200 is enough: the process may take a moment to exit
   * after its signal. A command that already ended, or one the server does not know, is fine: execd refuses to interrupt it
   * (HTTP 500), and its status says it is not running.
   */
  async interruptCommand(sid: string, id: string): Promise<void> {
    const ex = await this.commandEndpoint(sid);
    let answer: string;
    try {
      const r = await this.#fetch(`${ex.base}/command?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: ex.headers,
        signal: AbortSignal.timeout(this.#requestTimeoutMs),
      });
      answer = `HTTP ${r.status}: ${head(await r.text(), 300)}`;
      if (r.status === 200) return;
      if (UNREACHABLE_STATUSES.has(r.status)) throw new SandboxUnreachableError(`interrupt command ${id}: ${answer}`);
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      throw new SandboxTransportError(`interrupt command call dropped: ${errorText(error)}`);
    }
    if ((await this.commandStatus(sid, id))?.running)
      throw new SandboxError(`command ${id} still runs after its interrupt (${answer})`);
  }

  /** Throws for an answer that is not 200: 502, 503 and 504 as SandboxUnreachableError, others as SandboxError. */
  private async ensureAnswered(r: Response, what: string): Promise<void> {
    if (r.status === 200) return;
    const detail = `${what}: HTTP ${r.status}: ${head(await r.text().catch(() => ""), 300)}`;
    if (UNREACHABLE_STATUSES.has(r.status)) throw new SandboxUnreachableError(detail);
    throw new SandboxError(detail);
  }

  async upload(sid: string, path: string, data: Uint8Array, mode = 644): Promise<void> {
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify({ path, mode })], { type: "application/json" }), "metadata");
    form.append("file", new Blob([data], { type: "application/octet-stream" }), "file");
    const ex = await this.#execd(sid);
    const r = await this.#fetch(ex.base + "/files/upload", {
      method: "POST",
      headers: ex.headers,
      body: form,
      signal: AbortSignal.timeout(600_000),
    });
    if (r.status !== 200) throw new SandboxError(`upload ${path}: HTTP ${r.status}: ${head(await r.text(), 300)}`);
    await r.body?.cancel();
  }

  async download(sid: string, path: string): Promise<Buffer | null> {
    const ex = await this.#execd(sid);
    const url = new URL(ex.base + "/files/download");
    url.searchParams.set("path", path);
    const r = await this.#fetch(url, { headers: ex.headers, signal: AbortSignal.timeout(600_000) });
    if (r.status === 404) {
      await r.body?.cancel();
      return null;
    }
    if (r.status !== 200) throw new SandboxError(`download ${path}: HTTP ${r.status}: ${head(await r.text(), 300)}`);
    return Buffer.from(await r.arrayBuffer());
  }
}
