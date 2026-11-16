/** Issue comment: the run stopped and needs a person. */
import { run, type MessageProps } from "factory";

export default function Escalated(props: MessageProps["escalated"]) {
  return (
    <p>
      The factory stopped run <code>{run.id}</code> and needs a person: {props.reason}
    </p>
  );
}
