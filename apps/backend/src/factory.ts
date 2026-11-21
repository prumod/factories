/**
 * The module a definition template imports as "factory": the core's components, the `On`
 * registration type and the event types (see src/templates.ts).
 */
export {
  Callout,
  ChecksTable,
  CommandOutput,
  Evidence,
  FixAttempt,
  Frontmatter,
  IssueRef,
  Plan,
  ProtectedPaths,
  Questions,
  RunRef,
  TestCommand,
  TestOutput,
  Verdict,
} from "./components.js";
export { Fragment, type Node } from "./template.js";
export type { Agent, Config } from "./config.js";
export type { Run } from "./db.js";
export type { DoneCheck, EventBase, EventData, EventName, EventPayload, Handler, On, RunEvent, RunlessEvent, Verification } from "./templates.js";
