import { readFileSync } from "node:fs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RunMilestone, RunSummary } from "@factory/api";
import { z } from "zod";

interface FactoryRunSnapshot {
  run: RunSummary;
  stateEnteredAt: string;
  labels: Array<string>;
  milestones: Array<RunMilestone>;
  outcome: { state: string; reason: string | null; reply?: string } | null;
}

export interface FactoryReadSnapshot {
  runs: Array<FactoryRunSnapshot>;
  truncated: boolean;
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const readOnly = { readOnlyHint: true };

const { runs, truncated }: FactoryReadSnapshot = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const server = new McpServer({ name: "factory", version: "1.0.0" });
server.registerTool(
  "list_runs",
  {
    description:
      "List this factory's recent runs, newest first. All supplied labels must match. A truncated snapshot omits older runs. Use state_entered_at to ask when a run reached its current state.",
    annotations: readOnly,
    inputSchema: {
      state: z.string().optional().describe("Exact state, such as ESCALATED or DONE."),
      since: z.iso.datetime({ offset: true }).optional().describe("Inclusive ISO 8601 lower bound."),
      before: z.iso.datetime({ offset: true }).optional().describe("Exclusive ISO 8601 upper bound."),
      time_field: z.enum(["started_at", "state_entered_at"]).default("started_at"),
      labels: z.array(z.string()).optional(),
      offset: z.number().int().min(0).default(0),
    },
  },
  ({ state, since, before, time_field, labels, offset }) => {
    const from = since === undefined ? -Infinity : Date.parse(since);
    const until = before === undefined ? Infinity : Date.parse(before);
    const matching = runs.filter((entry) => {
      const time = Date.parse(time_field === "state_entered_at" ? entry.stateEnteredAt : entry.run.startedAt);
      return (
        (!state || entry.run.state === state) &&
        time >= from &&
        time < until &&
        (!labels || labels.every((label) => entry.labels.includes(label)))
      );
    });
    const page = matching.slice(offset, offset + 50);
    const nextOffset = offset + page.length;
    return json({
      ...(truncated ? { truncated } : {}),
      runs: page.map(({ run, labels, stateEnteredAt }) => ({ ...run, labels, stateEnteredAt })),
      ...(nextOffset < matching.length ? { nextOffset } : {}),
    });
  },
);
server.registerTool(
  "read_run",
  {
    description: "Read a run's milestones and outcome. Returns null when the run is outside this factory's snapshot.",
    annotations: readOnly,
    inputSchema: { run_id: z.string() },
  },
  ({ run_id }) => json(runs.find(({ run }) => run.id === run_id) ?? null),
);

await server.connect(new StdioServerTransport());
