/** The PLAN agent's prompt: its agent.md. */
import type { On } from "factory";

export default (on: On) => on("plan-prompt", ({ agent }) => <>{agent.prompt}</>);
