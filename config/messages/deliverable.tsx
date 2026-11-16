/** Issue comment: the foreman's restated deliverable, posted before any coding starts. */
import { run, type MessageProps } from "factory";

export default function Deliverable(props: MessageProps["deliverable"]) {
  return (
    <>
      <p>
        <strong>Deliverable:</strong> {props.deliverable}
      </p>
      <p>
        <strong>Verification:</strong> {props.verification}
      </p>
      <p>
        The factory is working on this issue (run <code>{run.id}</code>).
      </p>
    </>
  );
}
