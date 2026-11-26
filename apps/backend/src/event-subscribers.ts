/** The subscribers the engine wires at startup (`Engine` builds its bus here). */
import type { Ctx } from "./ctx.js";
import { createEventBus } from "./events.js";
import type { EventBus } from "./events.js";

/**
 * The bus of one engine. `pushed`, `pr_opened`, `merged` and `closed_unmerged` have no subscriber yet: the dashboard
 * reads them from the table. A `notification` goes to the factory's notifier. The notifier is read at delivery, so a
 * notifier swapped on the context is the one used. A redelivery after a crash between the send and `delivered_at`
 * sends the notice again: a webhook cannot be asked whether it already has it.
 */
export function createEngineBus(ctx: Pick<Ctx, "notifier">): EventBus {
  return createEventBus({
    notification: async ({ run_id: runId, payload }) => {
      const { event, issue_ref: issueRef, ticket_url: ticketUrl, message } = payload as Record<string, string>;
      await ctx.notifier.notify(event!, runId, issueRef!, ticketUrl!, message!);
    },
  });
}
