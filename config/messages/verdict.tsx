/** The SuperPlane artifact for a new verdict. */
import { Verdict, type On } from "factory";

export default (on: On) => on("verdict", ({ run }) => <Verdict verdict={run.verdict} />);
