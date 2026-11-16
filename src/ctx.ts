/**
 * What the engine needs from the rest of the core (orchestrator/steps.py Ctx, superplane.py,
 * opensandbox.py). Stage 4 implements these with the real step handlers and HTTP clients; the
 * engine imports none of them.
 */
import type { IntakeAdapter } from "./adapters/intake.js";
import type { Notifier } from "./adapters/notify.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";

/** The SuperPlane work-order client, as the engine uses it (superplane.SuperPlane). */
export interface WorkOrders {
  /** Create a work order on the board; its id. */
  createWorkOrder(title: string, description: string): Promise<string>;
  /** Start the state's line for the work order; the line's app calls the factory back to start the step. */
  dispatch(orderId: string, state: string): Promise<void>;
  comment(orderId: string, body: string): Promise<void>;
  artifact(orderId: string, kind: string, data: Record<string, unknown>): Promise<void>;
  close(orderId: string, result: string): Promise<void>;
}

/** One sandbox as OpenSandbox lists it. */
export interface SandboxInfo {
  id: string;
  metadata?: Record<string, string> | null;
}

/** The OpenSandbox client, as the engine uses it (opensandbox.OpenSandbox list and delete). */
export interface Sandboxes {
  list(): Promise<SandboxInfo[]>;
  delete(id: string): Promise<void>;
}

/** Text redaction (redact.Redactor). */
export interface TextRedactor {
  text(s: string): string;
}

/** The shared context of the engine and the step handlers (steps.Ctx, plus the store). */
export interface Ctx {
  cfg: Config;
  db: Db;
  intake: IntakeAdapter;
  notifier: Notifier;
  redactor: TextRedactor;
  superplane: WorkOrders;
  sandboxes: Sandboxes;
}

/**
 * Runs one claimed step to its end (steps.execute). It writes only its own step row: status,
 * outcome, error and artifacts. The engine reads that row on its next tick.
 */
export type StepExecutor = (ctx: Ctx, stepId: string) => Promise<void>;

/** The engine's one input: the shared context and the one step driver. */
export interface EngineCtx extends Ctx {
  execute: StepExecutor;
}
