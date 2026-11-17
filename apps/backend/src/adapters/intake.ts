/** IntakeAdapter interface and the marker the factory puts in its own comments. */

// Every comment the factory posts carries an invisible marker with an idempotency
// key, so a restarted run can tell which comments it already posted.
const MARKER_RE = /<!-- factory:([A-Za-z0-9:._-]+) -->/;

export function marker(key: string): string {
  return `<!-- factory:${key} -->`;
}

export function markerKey(body: string | null | undefined): string | null {
  const m = MARKER_RE.exec(body || "");
  return m ? m[1]! : null;
}

export interface TicketComment {
  id: number;
  author: string;
  body: string;
  created_at: string;
  from_factory: boolean;
}

/** A ticket validates against schemas/ticket.schema.json. */
export interface Ticket {
  source: string;
  ref: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  labels: string[];
  state: string;
  created_at: string;
  /** When the issue was last assigned to the factory in a way that meets the trigger (from poll only). */
  assigned_at?: string;
  comments: TicketComment[];
}

/** A ticket source. */
export interface IntakeAdapter {
  /** Every open ticket that matches an intake trigger, oldest first, with the automation that handles it. */
  poll(): Promise<Array<[automation: string, ticket: Ticket]>>;
  /** One ticket (open or closed) by its ref, e.g. 'owner/repo#12'. */
  get(ref: string): Promise<Ticket>;
  /** Post a comment once per key. Return the comment's URL (existing or new). */
  comment(ref: string, key: string, body: string): Promise<string>;
}
