# A wait releases the sandbox and resumes from a snapshot

A stage may ask a person for an approval or an answer, and the answer can take up to 7 days. The run waits in `AWAIT_APPROVAL` or `AWAIT_ANSWER` with no sandbox running. When the answer arrives, the stage resumes in a new sandbox restored from a snapshot of the old one, and its worker continues the same session with `claude --continue`. A sandbox left running for a week would hold resources for nothing, and a fresh run would lose the work the worker had done.

An OFS 0.1 Stage can declare Gates. The Worker evaluates their natural-language conditions during its work, and the factory opens Gates without conditions when the Stage finishes its work. A Gate uses the same snapshot flow and waits in `AWAIT_GATE`. The run thread accepts a reply for its current state sequence. The Foreman reads the redacted replies by Gate name when choosing the Transition. Configure the wait limit with `timeouts_minutes.AWAIT_GATE`. It defaults to seven days.

The worker's process must end at the request, because process memory does not survive. Two staging tests on 2026-11-26 verified the snapshot and restore path against OpenSandbox:

- **Filesystem and process check:** Snapshotted a sandbox, deleted it, and restored it into a new one. The snapshot was ready in about 3 seconds and the restored sandbox was running in about 2.4 seconds. Files, the Claude session file, and create-time environment variables survived. A background shell loop and a Node process with an in-memory counter did not: the counter stopped at its snapshot value and the loop was gone.
- **`claude --continue` check:** Ran a `claude -p` turn (`claude-haiku-4-5-20251001`) in a sandbox with `CLAUDE_CODE_OAUTH_TOKEN` passed only on the command (never at create time), snapshotted it (ready in 3.1 seconds), deleted the sandbox, restored a new sandbox from the snapshot, and ran `claude -p --continue`. Claude resumed the same `session_id` and recalled the value from the first turn.

A snapshot holds the sandbox's filesystem and create-time environment, so it can hold anything the worker wrote there. The factory passes the subscription token only on each command, never at create time, so snapshots do not hold it. Each snapshot is deleted when the resumed stage finishes or the run ends. Snapshot images take disk space, which is not yet measured.

Not yet verified: how much disk one snapshot takes, and whether a snapshot holds up across a host restart over several days.
