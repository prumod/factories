/** IntakeAdapter interface and the marker the factory puts in its own comments. */
import { createHash } from "node:crypto";

/** A ticket number for a source whose ids are not positive integers: the id itself when it is one, else a stable number derived from it. */
export function positiveIntFromId(id: string): number {
  if (/^[1-9][0-9]*$/.test(id)) {
    const n = Number(id);
    if (Number.isSafeInteger(n) && n <= 2_147_483_647) return n;
  }
  const digest = createHash("sha256").update(id).digest();
  return (digest.readUInt32BE(0) % 2_147_483_646) + 1;
}

// Every comment the factory posts ends with an invisible marker holding an idempotency
// key, so a restarted run can tell which comments it already posted. The footer is the
// last marker: text quoted inside the comment may hold markers of its own, ahead of it.
const MARKER_RE = /<!-- factory:([A-Za-z0-9:._-]+) -->/g;

export function marker(key: string): string {
  return `<!-- factory:${key} -->`;
}

export function markerKey(body: string | null | undefined): string | null {
  return [...(body || "").matchAll(MARKER_RE)].at(-1)?.[1] ?? null;
}

const FOOTER_RE = /<!-- factory:([A-Za-z0-9:._-]+) -->\s*$/;

/** The key of the marker that ends the body (the footer, then optional whitespace): a marker anywhere else is quoted text. */
export function footerKey(body: string | null | undefined): string | null {
  return FOOTER_RE.exec(body || "")?.[1] ?? null;
}

/** The source refused a comment for good: posting the same body again cannot succeed. */
export class CommentRejectedError extends Error {
  override name = "CommentRejectedError";
}

export interface TicketComment {
  id: number | string;
  author: string;
  body: string;
  created_at: string;
  from_factory: boolean;
  /** Written by a bot account (GitHub's `Bot` user type): not a person's, so it never answers a gate. */
  from_bot?: boolean;
  /** The Code host's relationship of the author to the repository (GitHub's `author_association`: OWNER, MEMBER, CONTRIBUTOR, NONE, ...). Absent for a comment that has none. */
  author_association?: string;
}

/**
 * A comment the operator wrote through the dashboard (an answer, a retry note). The factory also
 * posts it on the issue, as its own marked comment, but agents read the operator's own words as a
 * person's: `from_factory` is false. Its id is the idempotency key of the posted comment (a string;
 * GitHub's ids are numbers).
 */
export function operatorComment(key: string, body: string, at: Date): TicketComment {
  return { id: key, author: "operator", body, created_at: at.toISOString(), from_factory: false };
}

/**
 * `fresh` (read from the source) with the operator's comments that `known` holds. The source's own
 * copy of such a comment, found by its marker key, is dropped, so the ticket does not depend on the
 * source listing a comment that was just posted, and the operator's words are not read twice.
 */
export function withOperatorComments(fresh: Ticket, known: { comments?: ReadonlyArray<TicketComment> }): Ticket {
  const ours = (known.comments ?? []).filter((c) => typeof c.id === "string");
  const keys = new Set(ours.map((c) => c.id));
  const comments = [...fresh.comments.filter((c) => !keys.has(markerKey(c.body) ?? "")), ...ours];
  comments.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  return { ...fresh, comments };
}

/** A repository as GitHub names it now: its id stays the same when the repository is renamed. */
export interface RepositoryIdentity {
  id: number;
  name: string;
}

/** A ticket validates against schemas/ticket.schema.json. `source` is where it came from: GitHub, the Board or a schedule. */
export interface Ticket {
  source: string;
  ref: string;
  repo: string;
  /** GitHub's id of `repo`: a rename keeps it (GitHub tickets only). */
  repo_id?: number;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  labels: Array<string>;
  state: string;
  created_at: string;
  /** When the event that matched the trigger last happened: the assignment, the labeling or the comment (from poll only). */
  assigned_at?: string;
  comments: Array<TicketComment>;
}

/** A ticket source. */
export interface IntakeAdapter {
  /** Every open ticket that matches an intake trigger, oldest first, with the automation that handles it. */
  poll(): Promise<Array<[automation: string, ticket: Ticket]>>;
  /** One ticket (open or closed) by its ref, e.g. 'owner/repo#12'. */
  get(ref: string): Promise<Ticket>;
  /** Post a comment once per key. Return the comment's URL (existing or new). */
  comment(ref: string, key: string, body: string): Promise<string>;
  /**
   * The repository this intake reads, as GitHub names it now, and the one every later poll, `get` and `comment` uses.
   * `pinned` is the id the repository had when the factory first read it: the repository with that id is the one
   * wanted, whatever name another repository has taken since. Null when the source is not a repository.
   */
  repository?(pinned: number | null): Promise<RepositoryIdentity | null>;
  /** The repository GitHub says `name` is, or null when it says none (the name is unknown, or the App cannot see it). */
  identify?(name: string): Promise<RepositoryIdentity | null>;
}

/**
 * Combines multiple IntakeAdapters, routing `get` and `comment` by ref predicate so
 * different intake sources (e.g. GitHub Issues and Vercel Board) can run side by side.
 */
export class CompositeIntake implements IntakeAdapter {
  constructor(readonly sources: ReadonlyArray<{ matches: (ref: string) => boolean; adapter: IntakeAdapter }>) {}

  async poll(): Promise<Array<[automation: string, ticket: Ticket]>> {
    const out: Array<[string, Ticket]> = [];
    for (const { adapter } of this.sources) {
      out.push(...(await adapter.poll()));
    }
    out.sort((a, b) => Date.parse(a[1].created_at) - Date.parse(b[1].created_at));
    return out;
  }

  #resolve(ref: string): IntakeAdapter {
    const found = this.sources.find((s) => s.matches(ref));
    if (!found) throw new Error(`no IntakeAdapter registered for ref ${ref}`);
    return found.adapter;
  }

  async repository(pinned: number | null): Promise<RepositoryIdentity | null> {
    for (const { adapter } of this.sources) {
      const found = await adapter.repository?.(pinned);
      if (found) return found;
    }
    return null;
  }

  async identify(name: string): Promise<RepositoryIdentity | null> {
    for (const { adapter } of this.sources) {
      const found = await adapter.identify?.(name);
      if (found) return found;
    }
    return null;
  }

  get(ref: string): Promise<Ticket> {
    return this.#resolve(ref).get(ref);
  }

  comment(ref: string, key: string, body: string): Promise<string> {
    return this.#resolve(ref).comment(ref, key, body);
  }
}
