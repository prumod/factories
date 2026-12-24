import type { Run } from "../db.js";

export interface ThreadSyncAdapter {
  onStateChange(run: Run, state: string, prompt: string | null): Promise<void>;
  onOperatorAction(run: Run, action: string, text?: string): Promise<void>;
}

export class NullThreadSync implements ThreadSyncAdapter {
  async onStateChange(): Promise<void> {}
  async onOperatorAction(): Promise<void> {}
}
