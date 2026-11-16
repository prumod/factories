/**
 * The module a definition template imports as "factory": the core's components, the run being
 * rendered, and the props each template receives (see src/templates.ts).
 */
export {
  Callout,
  ChecksTable,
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
export { Fragment, context, run, type Context, type Node } from "./template.js";
export type { MessageProps, PrBodyData, PromptProps } from "./templates.js";
