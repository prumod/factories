/** Issue comment: the foreman's questions when the issue is unclear. */
import { Questions, run, type MessageProps } from "factory";

export default function NeedsInfo(props: MessageProps["needs-info"]) {
  return (
    <>
      <p>The factory needs more information before it can work on this issue:</p>
      <Questions items={props.questions} />
      <p>
        Reply in a comment and the run (<code>{run.id}</code>) continues.
      </p>
    </>
  );
}
