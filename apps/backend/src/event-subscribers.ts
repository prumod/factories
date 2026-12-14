/** The subscribers the engine wires at startup (`Engine` builds its bus here). */
import type { Ctx } from "./ctx.js";
import { createEventBus } from "./events.js";
import type { EventBus } from "./events.js";

/**
 * The bus of one engine. `pushed`, `pr_opened`, `merged` and `closed_unmerged` have no subscriber yet: the dashboard
 * reads them from the table. An `incident` goes to the incident tracker, which finds an issue it opened before by its
 * key. A `notification` goes to the factory's notifier. The notifier is read at delivery, so a
 * notifier swapped on the context is the one used. A redelivery after a crash between the send and `delivered_at`
 * sends the notice again: a webhook cannot be asked whether it already has it.
 */
export function createEngineBus(ctx: Pick<Ctx, "notifier" | "incidents">): EventBus {
  return createEventBus({
    // Without a tracker the incident stays pending: the deployment that runs the factory files it once one is wired.
    incident: async ({ payload, created_at: createdAt }) => {
      if (!ctx.incidents) throw new Error("no incident tracker is configured");
      const { repository, key, title, body, labels } = payload as Record<string, string> & { labels: Array<string> };
      await ctx.incidents.file({ repository: repository!, key: key!, title: title!, body: body!, labels }, createdAt);
    },
    notification: async ({ run_id: runId, payload }) => {
      const { event, issue_ref: issueRef, ticket_url: ticketUrl, message } = payload as Record<string, string>;
      await ctx.notifier.notify(event!, runId, issueRef!, ticketUrl!, message!);
    },
  });
}
