import type { StepCtx } from "./ctx.js";
import type { FactoryRunSnapshot } from "./factory-read-server.js";
import { runMilestones, summary } from "./run-views.js";

export const FACTORY_MCP_CONFIG = "/workspace/.factory/factory-mcp.json";
export const FACTORY_MCP_SERVER = "/workspace/.factory/factory-read-server.mjs";
export const FACTORY_MCP_DATA = "/workspace/.factory/factory-runs.json";
export const FACTORY_MCP_COMMAND = "/opt/factory-tools/bin/factory-node";

export const factoryMcpConfig = {
  mcpServers: {
    factory: { command: FACTORY_MCP_COMMAND, args: [FACTORY_MCP_SERVER, FACTORY_MCP_DATA] },
  },
};

export async function factoryRunSnapshot({
  cfg: definition,
  db,
  redactor,
}: StepCtx): Promise<Array<FactoryRunSnapshot>> {
  const redact = (text: string) => redactor.text(text);
  const runs = await db.listRuns(definition.name);
  // Only IDs from the factory-scoped query reach the milestone queries. The sandbox receives no store credentials.
  return Promise.all(
    runs.map(async (run) => {
      const [states, events, steps] = await Promise.all([
        db.states(run.id),
        db.eventsForRun(run.id),
        db.stepsForRun(run.id),
      ]);
      const view = summary(run, redact);
      const reason = states.at(-1)?.reason;
      const reply =
        view.kind === "question" &&
        steps.find((step) => step.status === "succeeded" && step.follow_up_id)?.outcome?.reply;
      return {
        run: view,
        stateEnteredAt: run.state_entered_at.toISOString(),
        labels: Array.isArray(run.ticket.labels)
          ? run.ticket.labels.filter((label) => typeof label === "string").map(redact)
          : [],
        milestones: runMilestones(run, states, events, redact, steps),
        outcome:
          view.endedAt === null
            ? null
            : {
                state: view.state,
                reason: reason ? redact(reason) : null,
                ...(typeof reply === "string" ? { reply: redact(reply) } : {}),
              },
      };
    }),
  );
}
