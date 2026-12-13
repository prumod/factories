/** Mirrors Gate and Question prompts, escalations and operator replies to an external thread. */
import type { Run } from "../db.js";

export interface ThreadSyncAdapter {
  /** Called after a run enters an attention state (AWAIT_GATE, AWAIT_ANSWER, ESCALATED). */
  onStateChange(run: Run, state: string, prompt: string | null): Promise<void>;
  /** Called after an operator acts on a run in the dashboard (answer, reply, retry). */
  onOperatorAction(run: Run, action: string, text?: string): Promise<void>;
}

export class NullThreadSync implements ThreadSyncAdapter {
  async onStateChange(): Promise<void> {}
  async onOperatorAction(): Promise<void> {}
}
