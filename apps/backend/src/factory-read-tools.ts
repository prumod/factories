import type { StepCtx } from "./ctx.js";
import type { FactoryReadSnapshot } from "./factory-read-server.js";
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

const MAX_SNAPSHOT_RUNS = 500;

export async function factoryRunSnapshot({ cfg: definition, db, redactor }: StepCtx): Promise<FactoryReadSnapshot> {
  const redact = (text: string) => redactor.text(text);
  const recent = await db.listRuns(definition.name, MAX_SNAPSHOT_RUNS + 1);
  const runs = recent.slice(0, MAX_SNAPSHOT_RUNS);
  // Only IDs from the factory-scoped query reach the milestone queries. The sandbox receives no store credentials.
  const history = await db.runHistory(runs.map((run) => run.id));
  return {
    truncated: recent.length > MAX_SNAPSHOT_RUNS,
    runs: runs.map((run) => {
      const states = history.states.get(run.id) ?? [];
      const events = history.events.get(run.id) ?? [];
      const steps = history.steps.get(run.id) ?? [];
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
  };
}
