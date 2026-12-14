/** The subscribers the engine wires at startup (`Engine` builds its bus here). */
import type { Ctx } from "./ctx.js";
import { createEventBus } from "./events.js";
import type { EventBus } from "./events.js";

/**
 * The bus of one engine. `pushed`, `pr_opened`, `merged` and `closed_unmerged` have no subscriber yet: the dashboard
 * reads them from the table. An `incident` goes to the incident tracker, which finds an issue it opened before by its
 * key, and the filed issue is recorded (`incidents`). A `notification` goes to the factory's notifier. The notifier is read at delivery, so a
 * notifier swapped on the context is the one used. A redelivery after a crash between the send and `delivered_at`
 * sends the notice again: a webhook cannot be asked whether it already has it.
 */
export function createEngineBus(ctx: Pick<Ctx, "notifier" | "incidents" | "db">): EventBus {
  return createEventBus({
    // Without a tracker the incident stays pending: the deployment that runs the factory files it once one is wired.
    // The filed issue is recorded with the state_seq the escalation gave the run: the run waits there for its fix.
    incident: async ({ run_id: runId, payload, created_at: createdAt }) => {
      if (!ctx.incidents) throw new Error("no incident tracker is configured");
      const {
        repository,
        key,
        title,
        body,
        labels,
        state_seq: stateSeq,
      } = payload as Record<string, string> & {
        labels: Array<string>;
        state_seq: number;
      };
      const filed = await ctx.incidents.file(
        { repository: repository!, key: key!, title: title!, body: body!, labels },
        createdAt,
      );
      await ctx.db.recordIncident({ key: key!, run_id: runId, state_seq: stateSeq, repository: repository!, ...filed });
    },
    notification: async ({ run_id: runId, payload }) => {
      const { event, issue_ref: issueRef, ticket_url: ticketUrl, message } = payload as Record<string, string>;
      await ctx.notifier.notify(event!, runId, issueRef!, ticketUrl!, message!);
    },
  });
}
