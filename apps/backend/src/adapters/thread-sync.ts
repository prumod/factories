/**
 * ThreadSyncAdapter: mirrors run gate prompts (NEEDS_INFO, AWAIT_PLAN_APPROVAL, ESCALATED) and
 * operator actions to an external thread (such as Vercel Board), and reads back human replies.
 */
import type { Run } from "../db.js";

export interface ThreadReply {
  id: string;
  author: string;
  body: string;
  created_at: string;
}

export interface ThreadSyncAdapter {
  /** Called after a run enters an attention state (NEEDS_INFO, AWAIT_PLAN_APPROVAL, ESCALATED). */
  onStateChange(run: Run, state: string, prompt: string | null): Promise<void>;
  /** Called after an operator acts on a run in the dashboard (answer, approve, request-changes, retry). */
  onOperatorAction(run: Run, action: string, text?: string): Promise<void>;
  /** Poll external human replies on the synced thread since `run.waiting_since`. */
  pollReplies(run: Run): Promise<Array<ThreadReply>>;
}

export class NullThreadSync implements ThreadSyncAdapter {
  async onStateChange(): Promise<void> {}
  async onOperatorAction(): Promise<void> {}
  async pollReplies(): Promise<Array<ThreadReply>> {
    return [];
  }
}
