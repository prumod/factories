import type { Ctx } from "./ctx.js";
import { createEventBus } from "./events.js";
import type { EventBus } from "./events.js";

export function createEngineBus(ctx: Pick<Ctx, "notifier" | "incidents" | "db">): EventBus {
  return createEventBus({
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
