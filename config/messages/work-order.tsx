/** The SuperPlane work order body: the issue URL, the run and the issue text. */
import { RunRef, run } from "factory";

export default function WorkOrder() {
  return (
    <>
      <p>{run.ticket.url}</p>
      <p>
        <RunRef />.
      </p>
      <p>{run.ticket.body}</p>
    </>
  );
}
