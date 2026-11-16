/** Issue comment: the factory will not work on the issue. */
import { run, type MessageProps } from "factory";

export default function Rejected(props: MessageProps["rejected"]) {
  return (
    <p>
      The factory will not work on this issue (run <code>{run.id}</code>): {props.reason}
    </p>
  );
}
