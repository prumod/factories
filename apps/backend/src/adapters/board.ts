/**
 * Vercel Board client and adapter implementations:
 * - BoardIntake (IntakeAdapter)
 * - BoardNotifier (Notifier)
 * - BoardThreadSync (ThreadSyncAdapter)
 */
import { createHash } from "node:crypto";
import { board } from '@vercel/board';
import type { Board, MessageView } from '@vercel/board';

import type { Run } from "../db.js";
import { marker, markerKey } from './intake.js';
import type { IntakeAdapter, Ticket, TicketComment } from './intake.js';
import type { Notifier } from "./notify.js";
import type { ThreadReply, ThreadSyncAdapter } from "./thread-sync.js";

/** Minimal subset of `@vercel/board`'s `Board` handle used by the adapters. */
export type BoardHandle = Pick<Board, "url" | "post" | "reply" | "thread" | "threads">;

export interface BoardClientOptions {
  url?: string;
  token?: string;
  name?: string;
}

export function createBoardClient(opts: BoardClientOptions = {}): Board {
  const url = opts.url ?? process.env.BOARD_URL;
  const token = opts.token ?? process.env.BOARD_TOKEN;
  const name = opts.name ?? process.env.BOARD_NAME;
  return board({
    ...(url ? { url } : {}),
    ...(token ? { token } : {}),
    ...(name ? { name } : {}),
  });
}

const BOARD_REF_PREFIX = "board:";

export function isBoardRef(ref: string): boolean {
  return ref.startsWith(BOARD_REF_PREFIX);
}

export function boardThreadId(ref: string): string {
  if (!isBoardRef(ref)) throw new Error(`invalid board ref: ${ref}`);
  const id = ref.slice(BOARD_REF_PREFIX.length);
  if (!id) throw new Error(`empty board thread id in ref: ${ref}`);
  return id;
}

function positiveIntFromId(id: string): number {
  if (/^[1-9][0-9]*$/.test(id)) {
    const n = Number(id);
    if (Number.isSafeInteger(n) && n <= 2_147_483_647) return n;
  }
  const digest = createHash("sha256").update(id).digest();
  return (digest.readUInt32BE(0) % 2_147_483_646) + 1;
}

function formatAuthor(by: MessageView["by"]): string {
  if ("profile" in by && by.profile) return `${by.principal}+${by.profile}`;
  if ("principal" in by && typeof by.principal === "string") return by.principal;
  if ("actor" in by && typeof by.actor === "string") return by.actor;
  return "unknown";
}

function splitTitleAndBody(text: string): [title: string, body: string] {
  const lines = text.split("\n");
  const idx = lines.findIndex((l) => l.trim().length > 0);
  if (idx === -1) return ["Board thread", ""];
  const title = lines[idx]!.replace(/^#+\s*/, "").trim() || "Board thread";
  const body = [...lines.slice(0, idx), ...lines.slice(idx + 1)].join("\n").trim();
  return [title, body];
}

function formatLabels(labels: Record<string, string>): Array<string> {
  return Object.entries(labels).map(([k, v]) => (v ? `${k}=${v}` : k));
}

function threadUrl(baseUrl: string, threadId: string, messageId?: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return messageId ? `${base}/threads/${threadId}#${messageId}` : `${base}/threads/${threadId}`;
}

export type BoardTrigger = readonly [name: string, labels: ReadonlyArray<string>];

export interface BoardIntakeOptions {
  board: BoardHandle;
  repo: string;
  channel: string;
  triggers: ReadonlyArray<BoardTrigger>;
}

/**
 * IntakeAdapter backed by a Vercel Board channel. Threads in `channel` become tickets with
 * `source: "board"` and `ref: "board:<threadId>"`.
 */
export class BoardIntake implements IntakeAdapter {
  readonly #board: BoardHandle;
  readonly #repo: string;
  readonly #channel: string;
  readonly #triggers: Array<[string, Set<string>]>;

  constructor(opts: BoardIntakeOptions) {
    this.#board = opts.board;
    this.#repo = opts.repo;
    this.#channel = opts.channel;
    this.#triggers = opts.triggers.map(([name, labels]) => [name, new Set(labels)]);
  }

  #toTicket(root: MessageView, replies: ReadonlyArray<MessageView>): Ticket {
    const [title, body] = splitTitleAndBody(root.text);
    const closed = root.deleted || root.labels["status"] === "closed" || root.labels["closed"] === "true";
    const comments: Array<TicketComment> = replies.flatMap((r) =>
      r.deleted
        ? []
        : [
            {
              id: r.id,
              author: formatAuthor(r.by),
              body: r.text,
              created_at: r.createdAt,
              from_factory: markerKey(r.text) !== null,
            },
          ],
    );
    return {
      source: "board",
      ref: `${BOARD_REF_PREFIX}${root.id}`,
      repo: this.#repo,
      number: positiveIntFromId(root.id),
      title,
      body,
      url: threadUrl(this.#board.url, root.id),
      author: formatAuthor(root.by),
      labels: formatLabels(root.labels),
      state: closed ? "closed" : "open",
      created_at: root.createdAt,
      comments,
    };
  }

  async poll(): Promise<Array<[string, Ticket]>> {
    const page = await this.#board.threads({ channel: this.#channel, limit: 100 });
    const out: Array<[string, Ticket]> = [];
    const sorted = [...page.threads].sort((a, b) => Date.parse(a.message.createdAt) - Date.parse(b.message.createdAt));
    for (const summary of sorted) {
      const root = summary.message;
      if (root.deleted || root.labels["status"] === "closed" || root.labels["closed"] === "true") continue;
      const rootLabels = new Set([...formatLabels(root.labels), ...Object.keys(root.labels), ...Object.values(root.labels)]);
      const matched = this.#triggers.find(([, wanted]) => wanted.size === 0 || [...wanted].some((w) => rootLabels.has(w)));
      if (!matched) continue;
      out.push([matched[0], this.#toTicket(root, [])]);
    }
    return out;
  }

  async get(ref: string): Promise<Ticket> {
    const id = boardThreadId(ref);
    const view = await this.#board.thread(id);
    return this.#toTicket(view.message, view.replies);
  }

  async comment(ref: string, key: string, body: string): Promise<string> {
    const id = boardThreadId(ref);
    const view = await this.#board.thread(id);
    const existing = view.replies.find((r) => !r.deleted && markerKey(r.text) === key);
    if (existing) return threadUrl(this.#board.url, id, existing.id);
    const posted = await this.#board.reply(id, {
      text: `${body}\n\n${marker(key)}`,
      id: key,
    });
    return threadUrl(this.#board.url, id, posted.id);
  }
}

export interface BoardNotifierOptions {
  board: BoardHandle;
  channel: string;
  escalationChannel?: string;
}

/** Notifier backed by Vercel Board channels. */
export class BoardNotifier implements Notifier {
  readonly #board: BoardHandle;
  readonly #channel: string;
  readonly #escalationChannel: string;

  constructor(opts: BoardNotifierOptions) {
    this.#board = opts.board;
    this.#channel = opts.channel;
    this.#escalationChannel = opts.escalationChannel ?? opts.channel;
  }

  async notify(event: string, runId: string, ref: string, url: string, message: string): Promise<void> {
    const target = event === "ESCALATED" ? this.#escalationChannel : this.#channel;
    const digest = createHash("sha256").update(`${runId}:${event}:${message}`).digest("hex").slice(0, 12);
    await this.#board.post(target, {
      text: `**${event}** \`${runId}\` (${ref}): ${message}\n${url}`,
      labels: { event, run: runId, ref },
      id: `notify:${runId}:${event}:${digest}`,
    });
  }
}

export interface BoardThreadSyncOptions {
  board: BoardHandle;
  channel: string;
}

/**
 * ThreadSyncAdapter backed by a Vercel Board channel. Creates one Board thread per factory run,
 * posts gate prompts and operator actions, and polls human replies back into the engine.
 */
export class BoardThreadSync implements ThreadSyncAdapter {
  readonly #board: BoardHandle;
  readonly #channel: string;

  constructor(opts: BoardThreadSyncOptions) {
    this.#board = opts.board;
    this.#channel = opts.channel;
  }

  async #findRunThread(runId: string): Promise<string | null> {
    const page = await this.#board.threads({ channel: this.#channel, label: { run: runId }, limit: 1 });
    return page.threads[0]?.message.id ?? null;
  }

  async #ensureRunThread(run: Run): Promise<string> {
    const existing = await this.#findRunThread(run.id);
    if (existing) return existing;
    const title = typeof run.ticket?.title === "string" ? run.ticket.title : run.issue_ref;
    const url = typeof run.ticket?.url === "string" ? run.ticket.url : "";
    const root = await this.#board.post(this.#channel, {
      text: `**${run.factory}** \`${run.id}\` — ${title} (${run.issue_ref})${url ? `\n${url}` : ""}`,
      labels: { run: run.id, factory: run.factory, ref: run.issue_ref },
      id: `run-thread:${run.id}`,
    });
    return root.id;
  }

  async onStateChange(run: Run, state: string, prompt: string | null): Promise<void> {
    const threadId = await this.#ensureRunThread(run);
    const key = `sync:${run.id}:${state}:${run.state_seq}`;
    const view = await this.#board.thread(threadId);
    if (view.replies.some((r) => !r.deleted && markerKey(r.text) === key)) return;
    const text = `**${state}**${prompt ? `\n\n${prompt}` : ""}\n\n${marker(key)}`;
    await this.#board.reply(threadId, { text, id: key });
  }

  async onOperatorAction(run: Run, action: string, text?: string): Promise<void> {
    const threadId = await this.#ensureRunThread(run);
    const key = `op:${run.id}:${action}:${run.state_seq}`;
    const view = await this.#board.thread(threadId);
    if (view.replies.some((r) => !r.deleted && markerKey(r.text) === key)) return;
    const body = `**Operator ${action}**${text ? `\n\n${text}` : ""}\n\n${marker(key)}`;
    await this.#board.reply(threadId, { text: body, id: key });
  }

  async pollReplies(run: Run): Promise<Array<ThreadReply>> {
    const threadId = await this.#findRunThread(run.id);
    if (!threadId) return [];
    const view = await this.#board.thread(threadId);
    const sinceMs = run.waiting_since ? run.waiting_since.getTime() : 0;
    return view.replies
      .filter((r) => !r.deleted && markerKey(r.text) === null && Date.parse(r.createdAt) > sinceMs)
      .map((r) => ({
        id: r.id,
        author: formatAuthor(r.by),
        body: r.text,
        created_at: r.createdAt,
      }));
  }
}
