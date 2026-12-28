---
status: accepted
---

# Sandbox and agent step decisions

These decisions about the steps, sandboxes and agent runs were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `apps/backend/src/agy.ts`

- The agy runner mirrors claude.ts: runs `agy -p` headless in /workspace/repo with stream-json and skipped permissions, writes transcript and stderr to /workspace/.factory/, and stages the host OAuth token into the sandbox HOME only for the duration of the command.

## `apps/backend/src/claude.ts`

- The Claude command removes the previous result file then execs Claude, replacing the shell so the command's status is Claude's own exit code or killing signal.
- With a gateway configured, Claude Code gets the gateway URL and key and no subscription token, so every request goes through the gateway; without one it gets only the subscription token.

## `apps/backend/src/factory-read-tools.ts`

- The factory read snapshot is built in the core: only run ids from the factory-scoped run query reach the milestone/history queries, and the sandbox receives a precomputed snapshot, never store credentials.

## `apps/backend/src/ocr-review.ts`

- VERIFY runs a secondary Open Code Review pass (ocr rule delegation, batched headless agy runs); in shadow mode its failures are captured in the result and never alter or fail the primary verdict.
- The agy auth token is staged into the sandbox user's own HOME with 0600 permissions and always removed afterwards, limiting its exposure inside the sandbox.

## `apps/backend/src/opensandbox.ts`

- Each agent step gets a fresh OpenSandbox sandbox; the client uses the lifecycle API on the server and the execd API inside the sandbox via the server proxy, written against OpenSandbox specs release-1.2.0.
- The factory's own agent tools (Claude Code, screenshot helper, git, curl) are mounted read-only into every sandbox at /opt/factory-tools and placed last on PATH, so the runner image's own tools win.
- SandboxTransportError means the command call dropped after sending (reset, timeout, stream ended without completion), so the command may still be running; a non-zero exit is not a transport error. Callers must not assume the command did not run.
- SandboxUnreachableError means the server could not take the call (connection failed, lookup timed out, or 502/503/504 from restart or a down proxy), so the command was never sent and is safe to retry.
- OpenSandbox's command status response carries exit_code and finished_at only once the command ended, and error only when it did not exit 0; the schema treats them as optional accordingly.
- A restore request names no image because the snapshot holds the filesystem and its source image; all other fields reuse the create spec so a restored sandbox has the same volume, egress allowlist and create-time environment.
- The container's own user (often root) only prepares /workspace and the home directory for the non-root sandbox user; every command then runs as the configured uid:gid.
- create() waits up to readyTimeoutS (default 300 s) because OpenSandbox answers the create request only after pulling the image, then must reach Running and start execd.
- Sandbox start waits for Running after POST /sandboxes, with a long request timeout, because the server answers only once the image is pulled, which takes minutes on a cold host.
- A Running sandbox is not ready for commands until execd answers, so start polls execd after the Running state before returning.
- The execd proxy URL names the server by the host it saw, so the client keeps its own base URL and takes only the path, making it work from any container on the network.
- An execd lookup that fails before an answer or gets 502/503/504 means the command was not sent (SandboxUnreachableError); any other answer such as 404 (sandbox gone) stays a distinct error.
- run() distinguishes calls the server could not take (unreachable, command not sent) from calls that dropped after sending, including timeouts (transport error, command may be running).
- Abort timeouts are truncated to whole milliseconds because AbortSignal.timeout throws on a fraction before sending, and bounds derived from a step's remaining time are seldom whole after float multiplication.
- startCommand returns the background command id from the stream's init event as soon as it arrives and leaves the command running; dropping before the id arrives is a transport error because the command may run with an unknown id.
- Only the stream's first init event is read; a failed cancel of the rest of the stream is ignored so an already parsed command id is never discarded.
- Interrupting a background command treats HTTP 200 as success (exit may lag the signal); execd's HTTP 500 for an already-ended or unknown command is accepted when its status shows it is not running.

## `apps/backend/src/push-broker.ts`

- The push broker is the only path from a run to its GitHub branch and serializes writes to a run's clone. A Revert holds a durable claim: claimRevert pins the sha and fences moves, the push follows, finishRevert clears claim, moves and records the push atomically; recover() redoes a crashed push.
- A pushed event must be recorded in the same transaction that stores the run's new head, so the outbox never disagrees with the run.
- A finished Revert records exactly one pushed event per claim, keyed by the claim token, in the same transaction as its move.
- A pr_opened event (opened or found) is recorded in the same transaction that stores the run's pr field.
- A Revert's target is the last baseline sha of the named step, falling back to the run's base sha.
- fenced() runs work under the run's push lock only after a fence callback reads the run's current row; steps throw Superseded from the fence once the run moved on or a Revert is pending, so stale steps never push.
- revert() returns false with nothing pushed when the claim lost to another move or Revert; policy refusals throw before claiming; a moved remote or refused push throws GitError and releases the claim; the push is leased so it never overwrites a newer commit.
- Revert recovery skips the push if the remote is already at the pinned sha, keeps the claim on fetch failure, releases it when the sha is refused, missing or the remote moved elsewhere, and otherwise keeps it so the next call retries.
- Shutdown waits, up to a timeout, until no push holds a run lock and no step awaits recording its end, including pushes that queue during the wait.
- awaitingEnd is called inside the step's fenced push so the lock and the end-wait overlap; the push lock is never released while the step's end is unaccounted for, so shutdown cannot lose a pushed step's result.
- Shutdown requires all push brokers to be idle at the same moment, rechecking until they are, because a broker idle when checked can take a lock later.
- The push lock is an in-process per-run lock, which suffices because exactly one engine serves a factory; it orders every write to a run's clone.
- A run continuing an earlier run's Workspace already has its branch; any other run gets a branch named for itself.
- The run's pushed head is read under the push lock, and the remote branch must still be at that head for a Revert to rewrite it.
- The remote-head check runs before claiming and before stopping the sandbox, so a commit pushed after the run's head refuses the Revert outright with no side effects.
- During Revert recovery a failed fetch is treated as transient: the claim stays and the next call retries.
- If the pinned sha is refused or missing after a successful fetch, no retry can succeed, so the claim is dropped to let the run move again.
- Revert recovery reads the remote after syncing because the push may have landed before the crash, in which case only the move remains.
- If someone else moved the branch (neither pinned sha nor expected head), recovery does not rewrite it: the claim is released before the sandbox stops and the run stays where it was.

## `apps/backend/src/redact.ts`

- Secret values are redacted from everything the factory stores or posts, through this single module.
- Only secret values of 8+ code points are redacted, longest first, so short values do not shred ordinary text and overlapping secrets are fully replaced.
- Stored JSON is redacted by walking the parsed value (keys included), not the serialized text, so a pattern removing a quote or backslash cannot break the JSON.
- Stored tickets redact all text fields (title, body, author, labels, comment bodies and authors) but keep refs, URLs, numbers, ids and timestamps intact, so the ticket keeps its shape and lookups.

## `apps/backend/src/sandbox-runner.ts`

- Each agent step owns exactly one OpenSandbox sandbox, created at step start and deleted at step end. Sandbox creation is fenced: if the run moved on, creation is refused and no sandbox is kept for a step the run no longer counts.
- ForemanChoiceFailure is a StepFailure subtype signalling an invalid Foreman choice; the engine escalates the run on its next tick rather than retrying the step.
- Superseded is thrown when the run moved on while a step ran; callers must drop all of that step's effects rather than treat it as a failure.
- A step's writes are fenced: they are refused (Superseded) if the run left the step's state, re-entered it (state_seq changed), or has a Revert pending. The push broker evaluates this fence under the run's push lock against the current run row.
- A single sandbox status read is capped at 30 seconds and additionally bounded by the step's remaining time, so a hung read cannot outlive the step's timeout.
- After a step's time is spent, the final agent-status read still gets at least a 10-second grace: the agent's own timeout ends it at that point and only this read can say how it ended, so the step may overrun slightly to avoid losing the outcome.
- The done check's exit code is persisted in the sandbox next to its output so a step re-attached after an Orchestrator restart can learn the result without re-running the command.
- loadInputs writes an inputs.done marker last, after every input and the runner's setup; a re-attached step treats the marker as proof that input loading completed and need not be repeated.
- When appending a session's output to a step's transcript file, a newline is inserted if the file ends mid-line (a session killed while writing), so the new session's first line is not merged into the torn line.
- Only PATH is set in a step sandbox's start environment; the agent's token is passed on each command instead, so no sandbox snapshot ever contains the token.
- AgentSandbox serves one step (a blueprint stage or the core's Grading phase) and runs what the stage resolves to via blueprint assignmentFor (Worker, Runner, Skills). It deliberately satisfies ocr-review's ReviewSandbox interface so review code can drive it.
- Agent commands a step starts are recorded on the step row so that a new Orchestrator after a restart can read their status from the sandbox and re-attach instead of starting the agent again.
- A re-attached sandbox's first agent turn collects the step's latest recorded agent command rather than starting a new one, so an agent still running across an Orchestrator restart is not duplicated.
- All sessions of a step share the state's timeout, measured from sandbox entry; for a re-attached step it is measured from the state's entry, so an Orchestrator restart does not grant extra time.
- A step skips loading inputs when a snapshot already holds them, when an earlier Orchestrator finished loading (inputs.done marker present), or when its agent already began (command recorded). Setup interrupted by a restart leaves neither, so inputs load again.
- When a re-attached step's agent already began a turn, the step's pre-agent commands (test command, done check) are not re-run, because they would race the still-running agent and overwrite its evidence.
- AgentSandbox.enter records the sandbox id on the step under a fence: a run that moved on before creation gets no sandbox; one that moved on, or whose step left running during creation, has the sandbox deleted immediately. Both cases throw Superseded.
- AgentSandbox.resume deletes the wait snapshot and clears the run's wait record only when the step function returns successfully; a step that throws keeps the snapshot so a retry can restore from it.
- Pausing a step for a wait snapshots its sandbox, stores the snapshot id on the run as the wait record, and releases the sandbox. It runs only after the agent command returned, so the Worker process has already ended.
- A stage's Skills are installed as Claude Code skills: repo-wide skills first, then the Worker's own, and a Worker skill replaces a repo-wide skill of the same name.
- The input archive is uploaded to /workspace rather than /tmp: execd writes it as root, and /workspace is owned by the sandbox user and not sticky, so that user can delete the archive after extracting it.
- Independent risk review runs in a fresh, empty working directory: no repository checkout, no runner setup hook, and no author session, so the reviewer is not influenced by the authoring context.
- putInputs removes any existing files at the input paths and the result file before writing, because repository commands already ran in the sandbox; the agent must read only the factory's own inputs, not files a repo command planted.
- A stake's command check restores the repo to the target sha, runs there, and returns only redacted output; raw output is not left in the sandbox where an agent could read it.
- For a re-attached Foreman turn whose agent already began, the factory MCP inputs are not rewritten; the existing config is reused if present, because the running agent may still be using its original factory-runs snapshot.
- Sandbox polling retries unreachable/transport errors with backoff but ends at once on other errors (e.g. 404); with a grace period each read asks for at least that long and one read is allowed after time runs out, so an agent that ended is not lost to the clock.
- After a re-attach, the first agent turn collects the step's latest agent command instead of starting one; a re-attached step's dead agent is relaunched in the same sandbox with the restart prompt at most twice, while elsewhere a dead agent fails the step.
- Before relaunching a dead agent, its output is kept first because a relaunch truncates the transcript; this happens even when the step then fails on the relaunch limit.
- An agent command's entry is recorded before start and its id right after; a dropped start leaves an id-less entry that re-attach refuses, so a second agent is never started beside one that may be running. Fence-refused starts do not start or are interrupted.
- execd's command timeout is the step's remaining time plus a final-read grace, only as a backstop for leaked processes, because poll bounds the wait and execd must not kill the agent first.
- Agent commands are recorded fenced: if the run moved on, recording is refused with Superseded.
- Agent end is read by polling status: exit code 0 or more ends the agent, -1 (signal) means dead; a command execd does not know (404) fails the step and the sandbox is deleted, since a forgetful execd may leave the process running.
- A dead agent's output is recorded on the step before relaunch so a later failure still shows transcript and models; the step keeps one transcript across sessions, and the sandbox copy is removed once kept so it is never kept twice.
- A done check removes its exit-code file before running, so a run that never finishes leaves no stale code for a later read to take as its own.
- A recorded exit code is read with cat through the command path within the step's time, so a server blip or failed download backs off and retries instead of failing the step; a missing file reads as no code.
- The agent step runs Claude Code or agy with the core-added step protocol, stores the redacted transcript, continues the session when restored from a snapshot or on later rounds, and snapshots and releases the sandbox itself when the Worker submits a Gate or Question.
- Every session of a step is appended to one transcript and one stderr file, in order, because the dashboard shows a step's single transcript with a Finished line after each session.

## `apps/backend/src/steps.ts`

- The deliverable used by later steps is the foreman's restated deliverable taken from the latest accepted triage outcome, scanning the run's steps newest first; with none, it is empty.
- A deliverable's verification is either { run } (a command the factory runs) or a criterion string left for the reviewer; doneCheckCommand returns only the command form, null for a criterion.
- Agents read the source's current ticket merged with the run's operator comments and redacted; the run stores that same value, and the raw source ticket is never returned so nothing reads it unredacted.
- In a sandbox restored from a wait, a step's first prompt is the person's reply to the Worker's question so the Worker continues its session; otherwise it is the stage's own prompt.
- When an agent died inside a re-attached sandbox, it is relaunched with its session continued and told so via the restart-prompt template rather than the stage prompt.
- A step's sandbox source has a priority order: the sandbox re-attached after an Orchestrator restart; the one the engine restored when the person replied (engine resumeWait); the wait's snapshot for a resumed stage (retry or failed restore); otherwise a fresh sandbox.
- A step re-attached after an Orchestrator restart keeps its previous sandbox, marked restored only if a wait's reply had restored it, so the restart does not lose the resumed session.
- Read-only stages (triage, plan, plain) get a sandbox with the ticket and the repository at the run's head when it has one, else the base branch, and the Worker writes its result from them.
- The repository fingerprint covers HEAD, staged and unstaged diffs and untracked files, not raw .git bytes, because a plain git status rewrites the index when inodes change and would falsely signal a change.
- Stakes attach to a run once: the first IMPLEMENT step takes every due stake that is neither suspended nor stuck, and later steps of the run reuse those attachments.
- The pushed result kind exists because an Orchestrator that ran the step before a restart may already have pushed the sandbox's commit as the run's head; the new Orchestrator records it instead of pushing again.
- For a goal-rounds step whose push happened before an Orchestrator restart, the verification command runs exactly once at the pushed head with no agent turn.
- A re-attached step counts as already pushed only if the sandbox holds out.bundle, a clean tree and HEAD equal to the run's recorded head; without the bundle, equal HEAD means the agent changed nothing, and only the bundle tells them apart.
- A deliverable's verification command drives a goal loop only in stages whose blueprint asks for goal-rounds; other stages ignore it.
- A re-attached step whose push already happened ends immediately as pushed: no goal round runs beside the already pushed head.
- Even after an Orchestrator restart, a goal-rounds step's verification command runs once at the pushed head without an agent turn, so a failing check fails the step exactly as without the restart.
- Even after an Orchestrator restart, a goal-rounds step's verification command runs once at the pushed head without an agent turn, so a failing check still fails the step.
- The goal loop continues the agent's session while the verification command fails, capped at the definition's max_goal_rounds sessions.
- Applying the bundle, pushing, and updating the run's head with its pushed event all happen under the push lock fenced to this step, so a superseded step cannot push or move the head.
- Before pushing, the step registers with PushBroker.awaitingEnd so shutdown waits until the step records its end after the push, avoiding a pushed-but-unrecorded head.
- The test command's exit-code file is removed before each run so a run that never finishes leaves no stale code for a later read to mistake as its own; output goes to the evidence folder.
- Verify re-checks protected-path violations at the head because a commit may land outside the implement push (an external commit), so no head is delivered unchecked.
- In a re-attached verify step whose agent already began, test and verification checks are not rerun beside the possibly still working agent; their recorded exit codes are read, and missing codes are settled after the agent's turn.
- In a re-attached verify step whose agent already began, checks are not rerun beside the agent, which may still read their output; recorded exit codes are read and missing ones settled after the turn.
- A check whose recorded exit code was missing after re-attach runs once the agent's turn ends, so the verdict never silently drops a check.
- In the verify verdict the factory's own facts (tamper findings, protected-path hits, exit codes) override the reviewer agent wherever they disagree.
- The coder transcript for a head is the final succeeded coder Step plus earlier Steps in the same Stage that asked a Gate or Question and were resumed by a reply, not by Rewind, Rerun or Continue; other earlier Steps belong to earlier attempts.
- For a stake's command check, the factory's recorded exit code decides the grade in both directions; the grader agent cannot grade a passing command 'again' or a failing one as passed.
- The PR description is built from plan, verdict, checks, evidence links and the tail of the test output, and the whole body is redacted before it is published to GitHub.
- The evidence branch push and the PR create/update happen under the push lock fenced to this step, so a superseded step cannot publish.
- Before pushing evidence, the step registers with PushBroker.awaitingEnd so shutdown waits until the step records its end after the push.
- An open PR (retry or restart) or merged PR on the branch is reused; a PR closed without merging gets replaced by a new one because its head may have been force-pushed and GitHub will not reopen it.
- Open or merged PRs on the branch are reused; a closed unmerged PR is replaced because GitHub refuses to reopen a PR whose head was force-pushed.
- The PR gets the routing labels that started the run: the issue's labels that are in the automation's labels filter; re-adding an existing label is a no-op, so retries are safe.
- The PR carries only the issue labels that are in the automation's labels filter; adding a label the PR already has is a GitHub no-op, so retries are safe.
- After creating a new PR the step sleeps 1.5s before posting the link comment, because GitHub timestamps have one-second resolution and the issue history must order the PR before the comment.
- GitHub timestamps have one-second resolution, so the link comment is posted in a later second than the new PR to keep the issue history ordered.
- Once the push and the PR are recorded, OPEN_PR calls endRecorded so shutdown stops waiting for the step immediately rather than after CI checks, which can take minutes.
- If the code host permanently rejects the PR-opened issue comment (CommentRejectedError), the step logs a warning and continues: the PR exists, so a refused link must not fail the step and escalate the run.
- When a run's change reaches its PR, each carried stake's schedule moves once per run: an enforced attachment passes its learning or relearning step as Good; an unaided attachment moves by its grade.
- Failed CI job logs are fetched by the core and passed, redacted, to the fix attempt because the core holds the GitHub App token and the coder's sandbox holds none.
- Every concluded job that is not success, neutral or skipped counts as failed, matching how waitForChecks counts runs, so timed-out and cancelled jobs also have their logs passed to the fix attempt.
- When GitHub will not provide a log, a redacted stand-in naming the reason replaces it, so the fix attempt still runs and knows the log is missing instead of failing.
- CI status is read from GitHub Actions workflow runs rather than check runs because fine-grained tokens can read workflow runs with Actions: Read, while check runs need other access.
- Core phase handlers are keyed by upper-case state names (GRADE, OPEN_PR) while stage IDs are lower case, so a blueprint stage can never shadow a core phase.
- Recording a step's end succeeds only while the step is still running; if Stop, Cancel, Rewind, Rerun or the sweep already interrupted it, that ending wins and this worker's outcome is dropped.
- Failing to delete an unused snapshot is only logged, never failing the step, because a leaked snapshot costs disk space, not correctness.
- execute runs one claimed step and records its outcome and never throws; every failure is converted into a recorded step failure.
- Before doing any work, a claimed step checks it is still current, because the run may have moved on since the claim; a step that no longer counts does nothing.
- Step outcomes are redacted before storage because they contain agent-written text that may echo secrets.
- execute always calls endRecorded in finally, whether the end was recorded or dropped, so shutdown never waits forever on a pushed step.

## `apps/backend/src/tamper.ts`

- Deterministic test-tamper findings are facts the verifier agent must honour: any finding forces tamper_check 'suspicious' and a failing verdict, regardless of the agent's own judgement.
- Deleted files diff against /dev/null, so their removed lines never reach the line-level checks; deletions are detected only by the name-status checks.

## `apps/backend/src/tar.ts`

- A PAX record is '<len> key=value\n' where len counts the whole record including its own digits, so the length is computed iteratively.
- addPath archives a local tree recursively and keeps symbolic links as links rather than following them, matching Python tarfile.add.
- The sandbox-input tar writer deliberately skips sockets, FIFOs and device files; only regular files, directories and symlinks are archived.

## `apps/backend/src/transcript.ts`

- One reader per Harness turns stored transcript lines into shared events for all backend consumers; lines split on \n only so line numbers match the raw view and a raw U+2028 stays inside its JSON string; input is already redacted by the step runner.
- Transcript lineCount is the same line count the raw view uses, so timeline ticks and raw-view line numbers agree.
- Claude Code starts subagents with the Task or Agent tool; both names are recognised because Claude Code renamed the tool across versions.
- Consecutive text blocks of a Claude turn merge into one message only while no other event came between them, so interleaved tool calls keep messages in order.
- agy stream-json emits init, step_update and result; a step sends several updates under one step_index, subagent steps carry their own conversation_id, and a resumed session may restart step numbering at zero, so the reader keys by session and conversation.
- In agy transcripts a subagent's result ends only that subagent, not the session, because its parent call is still running.
- ADAPTERS is a Record over Harness so adding a Harness is a type error until it has a transcript adapter.
- A step with no stored Harness or an unknown value is read as a Claude step, and a non-JSON line still counts toward line numbering so numbers match the raw view.
- Unparseable lines (non-JSON or a tail starting mid-line) are skipped silently but still counted, since stored transcripts may be truncated.
- When a step wrote no result file, its outcome falls back to the last finish event in the transcript.
