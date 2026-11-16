/** The SuperPlane work order body: the issue URL, the run and the issue text. */
import { RunRef, type On } from "factory";

export default (on: On) =>
  on("work-order", ({ run }) => (
    <>
      <p>{run.ticket.url}</p>
      <p>
        <RunRef id={run.id} />.
      </p>
      <p>{run.ticket.body}</p>
    </>
  ));
