/** The SuperPlane artifact for a new plan. */
import { Plan, type On } from "factory";

export default (on: On) => on("plan", ({ run }) => <Plan plan={run.plan} />);
