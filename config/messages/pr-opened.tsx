/** Issue comment: the link to the pull request. */
import { run, type MessageProps } from "factory";

export default function PrOpened(props: MessageProps["pr-opened"]) {
  return (
    <p>
      The factory opened {props.prUrl} for this issue (run <code>{run.id}</code>). A human reviews and merges it.
    </p>
  );
}
