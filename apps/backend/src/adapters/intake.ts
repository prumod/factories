import { createHash } from "node:crypto";

export function positiveIntFromId(id: string): number {
  if (/^[1-9][0-9]*$/.test(id)) {
    const n = Number(id);
    if (Number.isSafeInteger(n) && n <= 2_147_483_647) return n;
  }
  const digest = createHash("sha256").update(id).digest();
  return (digest.readUInt32BE(0) % 2_147_483_646) + 1;
}

const MARKER_RE = /<!-- factory:([A-Za-z0-9:._-]+) -->/g;

export function marker(key: string): string {
  return `<!-- factory:${key} -->`;
}

export function markerKey(body: string | null | undefined): string | null {
  return [...(body || "").matchAll(MARKER_RE)].at(-1)?.[1] ?? null;
}

const FOOTER_RE = /<!-- factory:([A-Za-z0-9:._-]+) -->\s*$/;

export function footerKey(body: string | null | undefined): string | null {
  return FOOTER_RE.exec(body || "")?.[1] ?? null;
}

export class CommentRejectedError extends Error {
  override name = "CommentRejectedError";
}

export interface TicketComment {
  id: number | string;
  author: string;
  body: string;
  created_at: string;
  from_factory: boolean;
  from_bot?: boolean;
  author_association?: string;
}

export function operatorComment(key: string, body: string, at: Date): TicketComment {
  return { id: key, author: "operator", body, created_at: at.toISOString(), from_factory: false };
}

export function withOperatorComments(fresh: Ticket, known: { comments?: ReadonlyArray<TicketComment> }): Ticket {
  const ours = (known.comments ?? []).filter((c) => typeof c.id === "string");
  const keys = new Set(ours.map((c) => c.id));
  const comments = [...fresh.comments.filter((c) => !keys.has(markerKey(c.body) ?? "")), ...ours];
  comments.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  return { ...fresh, comments };
}

export interface RepositoryIdentity {
  id: number;
  name: string;
}

export interface Ticket {
  source: string;
  ref: string;
  repo: string;
  repo_id?: number;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  labels: Array<string>;
  state: string;
  created_at: string;
  assigned_at?: string;
  comments: Array<TicketComment>;
}

export interface IntakeAdapter {
  poll(): Promise<Array<[automation: string, ticket: Ticket]>>;
  get(ref: string): Promise<Ticket>;
  comment(ref: string, key: string, body: string): Promise<string>;
  repository?(pinned: number | null): Promise<RepositoryIdentity | null>;
  identify?(name: string): Promise<RepositoryIdentity | null>;
}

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
