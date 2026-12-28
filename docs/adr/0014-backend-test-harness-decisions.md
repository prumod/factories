---
status: accepted
---

# Backend test harness decisions

These decisions about the backend tests, fakes and harnesses were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `apps/backend/test/access-store.test.ts`

- Access-request tests run one shared contract against both the in-memory store and real Postgres so the two implementations cannot drift.

## `apps/backend/test/agent-run-protocol.test.ts`

- Per spec #282, each agent turn runs as a background command recorded on the step, and the Orchestrator polls its status, so OpenSandbox restarts, dropped calls or Orchestrator restarts do not lose the turn.
- A stale result file from an earlier turn is removed by the agent command itself inside the sandbox, not by the Orchestrator.
- When a step times out, its sandbox is deleted and the running agent with it, so no orphaned agent keeps working.
- Status reads that hit a transport error back off exponentially, doubling the wait each time from 10 s, instead of failing the step.
- If the start call drops before the command id is known, the sandbox is deleted, because an agent no one can read must not keep running.
- Even once the step's time is spent, one final status read with a 10 s bound is still allowed, so an agent finishing at the deadline is not lost.
- Call time bounds derive from a millisecond-precision time left that is not a whole number after seconds-to-ms float conversion, so bounds must be rounded before use.
- After an Orchestrator restart, a turn that already finished in the sandbox is collected from its recorded command, not started again.

## `apps/backend/test/agent-sandbox.test.ts`

- A step's sandbox is deleted even when the step fails, so failures never leak sandboxes.

## `apps/backend/test/agy.test.ts`

- After running agy, the staged auth token file is deleted from the sandbox so the credential does not persist for later commands.

## `apps/backend/test/api.test.ts`

- The api.ts health endpoint is what docker compose polls to decide the service is healthy, so its contract must stay stable.

## `apps/backend/test/automation-triggers.test.ts`

- Trigger tests cover two layers: GitHub intake filtering against a fake GitHub, and the real engine with Postgres and a git remote where only GitHub, OpenSandbox and Claude are fakes; a schedule firing starts one run however often the engine ticks or restarts.
- An automation with no stage field starts its runs at the blueprint's entry Stage (triage).
- Comments carrying the factory's own marker (<!-- factory:run-... -->) never trigger runs, so the factory cannot retrigger itself.
- After a run on an issue ends, only comments newer than the run's end can start a new run; older comments are ignored.
- When the target repository is renamed and factory.yaml updated, existing runs keep matching their issues because runs are tied to the repository id, not its name.
- If a renamed repository's old name is taken by another repository, the factory must not act on the squatter's issues; runs follow the repository id.
- Each poll starts every schedule firing within a 15-minute grace window; firings older than the window when polling resumes are skipped rather than replayed.

## `apps/backend/test/blueprint-engine.test.ts`

- Blueprint engine tests use the real engine, step handlers, Postgres and an on-disk git remote; only GitHub, OpenSandbox and Claude Code are faked. They prove routing through stages, fresh sandboxes per Stage, guardrails over Worker routes and core grading of unaided stakes.
- A Gate reply reaches the resumed Worker through its continuation prompt, not through .factory/feedback.json, and the wait snapshot is deleted exactly once after resuming.
- What a triage needs_info result does is decided by the definition's routing, not the core: with an unconditional route to plan, needs_info stops nothing.
- The Foreman's transition choice after a Gate must follow the Gate reply it is shown; it cannot route to implement without having read the reply.
- Code must not rely on the order of db.stepsForRun results; the test reverses the listing to prove nothing depends on it.
- A restored sandbox gives files new inodes, and a Harness running git status then rewrites .git/index, so follow-up change detection must ignore raw .git bytes.
- The foreman's sandbox receives the stage Skills but not the implementer's own Skill.
- The reviewer's prompt deliberately omits the enforced stake rules the coder was held to, so review is independent of those rules.
- An external commit that lands on the run branch after the implement push can only be caught at verification, which re-checks protected paths at the head.
- An unaided stake's rule is withheld from the coder's prompt because the coder is being tested on recalling it without help.

## `apps/backend/test/bundle-tools.test.ts`

- docker/bundle-tools.sh builds the agent tools bundle into /opt/factory-tools during the image build; sandboxes use that fixed path.
- The tools bundle ID that triggers a tools volume refresh must change when any file, even an empty marker, is added; the test reuses the script's actual ID command since each image build starts from an empty target.

## `apps/backend/test/check-core.test.ts`

- scripts/check-core.sh fails on organization literals in apps/ or packages/ and on reads of environment variables outside an allowed list; other violation kinds are covered by core-split tests.
- check-core skips build output, installed dependencies and run data (deploy/data) because they are not code.
- check-core tests run on a copy of the core and definition in its own git repository so planted violation files never touch the real checkout.

## `apps/backend/test/clear-git-env.ts`

- Tests clear GIT_DIR, GIT_INDEX_FILE and similar before each file because git hooks set them to the pushing checkout, and tests running git in temp repos would otherwise commit into that checkout.

## `apps/backend/test/cli.test.ts`

- serve runs migrate, starts the API, recovers, then ticks; the first tick polls intake (listing open runs) before advancing them.
- The GitHub client receives the App's token source function, not a token string, so tokens refresh as installation tokens expire.
- Per ADR 0005, the dashboard starts listening only after recovery so an operator action cannot race a step being re-attached.

## `apps/backend/test/connect-flow.test.ts`

- The owner's connect flow keeps a draft while the owner is away on GitHub (with a TTL) and turns it into a connection when they return.

## `apps/backend/test/core-split.test.ts`

- The scratch copy for core-split tests takes tracked files only, so secrets in deploy/.env and run data are never copied.
- The scratch copy symlinks node_modules because check-core.sh reads the definition with the yaml package.
- check-core derives forbidden literals from the definition's values (repo, owner, etc.) or fixed patterns, one violation kind per rule.
- check-core finds an organization literal because the definition sets that value, not because the script hard-codes it; the literal list follows the definition.

## `apps/backend/test/corpus/doc-trees.ts`

- The vendored Open Factory Spec doc snippets are never edited; each is wrapped only with the files it names (and factory.yaml for Blueprint fragments). The module avoids vitest imports so application and loader tests can both build the trees.
- The spec's Runner snippet becomes the default Runner of every wrapped tree because docs/workers.md names linux-standard.

## `apps/backend/test/corpus/normalise-warp.ts`

- normalise-warp converts Warp's v1alpha1 examples into Open Factory Spec 0.1 trees; rewritten YAML loses comments and layout, but parsed Blueprints, Worker and scorer Markdown and all other files are preserved byte for byte, as ofs-corpus-normaliser.test.ts checks.
- The Warp examples are pinned to a specific commit, and ofs-corpus.test.ts hashes the vendored files against it to detect drift.
- Keys that exist only in Warp's v1alpha1 dialect are dropped because the spec's schemas have no place for them.
- Only Warp's two own harness.auth.source values (managed, managedSecret) are stripped; any other value, including typos, is kept so the schema catches it.
- Warp scorers take identity from their folder while the spec requires a name, so the normaliser adds the folder slug as name when missing.

## `apps/backend/test/corpus/outcomes.ts`

- Each corpus definition loads or is rejected with one exact reason from spec #326: unsupported features rejected at load (decision 13), Blueprint required (owner approval 2026-12-11), or a temporary limitation that must be removed from the table when its ticket ships.

## `apps/backend/test/corpus/run-harness.ts`

- The corpus run harness uses the real engine, step handlers, Postgres and git remote with GitHub, OpenSandbox and Claude faked; the definition's own automation starts the run and Foreman transitions follow a scripted list of Stage names.

## `apps/backend/test/corpus/warp-trees.ts`

- warp-trees avoids importing vitest so both application and loader tests can build the normalised Warp trees.

## `apps/backend/test/cron.test.ts`

- Like classic cron, when both day-of-month and day-of-week are set a schedule fires on either; with a star on one side only the other side counts.

## `apps/backend/test/dashboard-actions.test.ts`

- The dashboard app needs its public URL at build time, so tests listen first and build the app afterwards.
- Dashboard action routes accept an absent body but refuse a present body that is not a JSON object.
- Action responses omit the recorded field when there is nothing to record (reply, retry without note), distinct from false when recording on the issue failed.
- Dashboard actions must reject simple cross-site POSTs (text/plain forms with the operator's cookie attached) as CSRF protection.

## `apps/backend/test/dashboard-worker-tries.test.ts`

- A Worker's recent tries are the newest steps of its own states up to the page size, even when other Workers sharing the same role have newer steps.

## `apps/backend/test/dashboard.test.ts`

- Dashboard sign-in is tested over HTTP here (OAuth state, session cookie flags and signature, expiry, redirect, deployment settings); browser-level behaviour belongs to the Playwright suite in apps/browser/e2e.
- The dashboard app needs its public URL at build time, so tests listen first and build the app afterwards.
- The owner can always sign in: a denied access_requests row for the owner's login never locks the owner out.
- Steps recorded before the provider column existed have no provider, and readers must treat them as Claude steps.
- A deleted stake with no grades appears neither in the stakes list nor in deletedStakes; only deleted stakes with grade history are shown.
- Deciding an access request that is already decided answers 409; deciding for an unknown login answers 404.
- A pending user's sign-in issues no session cookie, so pending users cannot act; rewind and rerun answer 401 before reaching the engine.
- For rewind and rerun, an omitted state_seq means no gate: the engine acts without the optimistic state_seq check.

## `apps/backend/test/definition-paths.ts`

- Test definition paths resolve from the repo root rather than this file, so the built harness copy in apps/backend/dist/test (used by dashboard E2E) finds the same files.

## `apps/backend/test/definition-protection.test.ts`

- Per #305 a run must not change the rules that run it: the push guardrail refuses changes to the definition's own folder in the target repo even if protected_paths omits it.

## `apps/backend/test/definition-source.test.ts`

- GitHub's GET git/blobs body is base64 wrapped at 60 characters with newlines, so the fetcher must decode wrapped base64.
- The fetcher decodes line-wrapped base64 exactly, skips directories and submodules as non-files, and treats the configured subfolder as the definition root.
- Every definitions fetch call is authorized with the App token, and the tree is requested recursively in a single call.
- A fetched definition is not current until recorded with recordCurrent; fetched-but-unrecorded commits are never served.
- Fetching the same commit for a different path (whole repo) must not overwrite the accepted subfolder fetch; each source is stored separately.

## `apps/backend/test/definition.test.ts`

- The core is generic: it loads any organization's definition only from the definition directory it is given, never from organization values in core code. The definition tests prove this by loading a definition rewritten for another organization.

## `apps/backend/test/definition/policies/agent-permissions.yaml`

- Coding agents never receive the GitHub token in their sandbox; the orchestrator's push broker is the only writer to the repository and enforces the agent-permissions policy (branch prefix, force-push and protected paths) when it pushes.
- Secrets listed in the agent-permissions policy enter a sandbox only as per-command environment variables, never as files or sandbox-wide environment, so they exist only for the command that needs them.

## `apps/backend/test/definition/policies/redaction.yaml`

- Redaction patterns from the redaction policy apply to every stored transcript, log and evidence text file, and the exact values of the listed environment variables are always redacted as well, regardless of pattern matches.

## `apps/backend/test/dropped-call-run.test.ts`

- An agent turn runs as a background command in the sandbox and the step polls its status until it ends, so an OpenSandbox restart or network blip during the turn does not lose the run (spec #282). The test keeps the engine, step handlers, Postgres and git real; only GitHub, OpenSandbox and Claude are faked.

## `apps/backend/test/engine-db.test.ts`

- The store and engine tests run against a real Postgres from FACTORY_TEST_DATABASE_URL (a user allowed to create databases), each test getting its own fresh database; without the variable every test is skipped.
- Test databases are dropped after each test, once their pools close, rather than all at the end, because dropping every test's databases in one final hook outlasts the hook's timeout.
- Scripted Worker results describe what the Worker found, not where it routed the run; a stage with several routes gets its happy route unless the script names one, keeping scripts focused on findings.
- The test world keys posted comments by idempotency key, mirroring how GitHubIntake finds an already-posted comment by its marker, so comment deduplication is tested.
- The test world can simulate GitHub's read-after-write lag (a posted comment not yet listed) so tests prove the engine does not double-post when its own comment is not visible yet.
- The fake sandbox service can fail deletes quietly (logs, returns, sandbox stays listed), mirroring OpenSandbox.delete on service failure, so tests cover the engine's handling of leaked sandboxes.
- The scripted executor updates the run's head_sha when a step reports ok with a head_sha, mirroring what the implement handler does when it pushes.
- The fake intake appends the idempotency marker to the comment and flags it as the factory's own, mirroring how GitHub shows the factory's comment, unless the lag simulation hides it.
- The db test world throws on snapshot because none of its runs waits on a Worker's request, so any snapshot call reveals an unexpected wait path.
- A heartbeat dated earlier than the stored one does not move it back, so a clock going backwards cannot erase or invent downtime.
- An issue can have only one run across all factories: a second factory's createRun for an issue another factory is working returns null, so two factories never work the same issue.
- Scheduled firings are unique per factory, not globally: two factories with the same automation name each keep their own run for the same firing ref.
- db.move updates state, state_seq and run_states in one transaction, so a failing move rolls all three back together and leaves the run unchanged.
- createStep inserts with ON CONFLICT DO NOTHING and returns the existing row, so creating the same step try twice is idempotent and never overwrites the first try's role.
- updateStep only updates running steps, so a pending or finished step row cannot be modified by a late or misdirected update.
- An escalated run with an incident keeps waiting after its fix merges until the process runs a core revision that contains the fix commit, so runs resume only on code that actually has the fix.
- When a deploy starts a core containing the incident's fix, the run continues where it failed: it moves back to the failed stage at the end of one tick, runs the step on the next, then moves on.
- A step's late result after its run timed out and escalated lands only on its own step row; the run stays ESCALATED, so a stale step can never move a run.
- On recovery, a running step that never recorded a sandbox is marked interrupted ('its sandbox was gone') because there is nothing to re-attach it to.
- After a run reaches DONE, intake starts a new run for the same issue only when it is reassigned after the run finished; without reassignment no new run starts.
- A restarted run starts in its own Workspace unless the person (workspace option) or the factory (runs.new.workspace) asks to continue the restarted run's branch.
- restartRun must still resolve with the fresh run when the scheduler moves it out of RECEIVED between the replacement's commit and the restart's own move, because the scheduler can pick up the queued run at any time.
- replaceRun cancels the old run and inserts the new one in a single transaction, so a failing insert after the cancel was written rolls the cancel back too.
- A Revert push is recorded as a pushed event keyed by its revert claim's token, not by the sha, so it is distinguishable from a step's push and a later action may push the same sha again.
- Reverting the branch to a step uses the baseline SHA recorded on that step's latest entry, so a revert to implement restores the branch as it was when implement last began.
- Reverting to a step entered before any commit was pushed (e.g. plan) falls back to the run's initial base_sha, since no baseline commit exists there.
- Entering implement with head_sha equal to base_sha counts as the first implement, not a fix attempt, so fix_attempts stays 0 and no route feedback is stored after a revert to plan.
- Revert idempotency is scoped to state_seq: once an action moves state_seq, a later revert is a new action and pushes again even to a sha pushed before.
- A revert claimed at a state_seq but not finished blocks any other revert at that state_seq without pushing, because the earlier push may or may not have happened; recovery completes the claimed move.
- Recovery of a pending revert pushes the sha pinned in the claim, not a target recomputed from current run state, so a crash mid-revert finishes exactly the move that was claimed.
- Concurrent reverts at the same state_seq race on the revert claim; only the winner pushes and the loser is refused with wrong_state before any push, so two operators cannot both rewrite the branch.
- Recovery of a pending revert pushes the sha pinned in the claim, not a target recomputed from the run's current base_sha, because the base may move after a crash.
- Advance skips a run with a pending revert claim until tick's recovery finishes the claimed move, so no step starts on a branch whose state is uncertain.
- A follow-up's sandbox stays live outside Stage states, so the sweep treats it as orphaned only once its run moves on (rerun, cancel), not because the run is outside a Stage.
- A failing sandbox listing during the sweep must not fail the tick: the engine swallows OpenSandbox outages in the sweep so run progress continues.
- An open run stored without definition_format (before the cutover) cannot be advanced by the factory, because its states cannot be interpreted against the current definition format.

## `apps/backend/test/engine-dispatch.test.ts`

- The dispatch tests use an identity redactor by default; the engine redacts every reason it stores, and a test that checks redaction supplies its own redactor.

## `apps/backend/test/engine-states.test.ts`

- The fixed states (RECEIVED, core phases, waits, STOPPED, terminals) must be everything a run record may show besides blueprint stages, and narrower state lists must be subsets; a test keeps engine.ts's lists in step.
- The engine names fixed states only as literals in move(run, "X") and finish(run, "X") calls, and never names Stages as literals since they come from the blueprint; the states test scans engine.ts source for those literals.

## `apps/backend/test/event-id.test.ts`

- Event ids are UUIDv5 over the JSON array [runId, kind, subject] in EVENTS_NAMESPACE; the expected value was computed independently (Python uuid5), and the derivation must never change once events exist.

## `apps/backend/test/events-outbox.test.ts`

- An event is written in the same transaction as the change that caused it, and the dispatcher delivers it at least once, so subscribers must be idempotent.

## `apps/backend/test/fakes.ts`

- The fake refuses issue comments over 65,536 characters with a 422, matching GitHub's comment length limit, so tests cover the factory's handling of oversized comments.
- The fake's comment POST asks a per-test failure hook for an error (422, 502) to simulate GitHub failures, and always refuses a body over GitHub's limit with a 422.
- Definitions repos the App is not installed on answer 404 in the fake, as GitHub does for an uninstalled App, so tests cover the factory's handling of missing installations.
- The fake keeps a repository's former names and redirects them to it until another repository takes the name, modelling GitHub's rename redirects so tests cover rename and name-squatting.
- The fake repository keeps its id across renames, as GitHub does, so the factory can follow a repository by id.
- A rename in the fake keeps issues, answers the API under the new name and redirects the old name, mirroring GitHub's rename behaviour.
- When another repository takes a former name, the old name stops redirecting and answers for the new repository, as on GitHub, so tests cover the factory not following a squatted name.
- The fake parses ref paths as GitHub does: an unencoded # or ? ends the path and segments are decoded, so tests catch branch names the factory fails to encode.
- The fake Claude Code resumes from the session file in the sandbox's home that claude --continue reads (spec #178), so a restored sandbox keeps its session only if its filesystem does.
- A fresh Claude Code turn starts a session named after its sandbox, while a continued turn resumes the session stored in the sandbox's files, so a restored sandbox keeps its session only if its filesystem does.
- The Claude Code stand-in names its session in each transcript and fails claude --continue with exit 1 and no result when there is no session to continue, as real Claude Code does.
- The outbox keeps one row per business key (run, kind, subject), the first kept, listed in insertion order; the in-memory store mirrors PgDb.eventsForRun so handler tests see the same event semantics.
- createStep creates a pending step only for the run's current state and state_seq and refuses when the run moved on or a Revert is pending, so a stale tick or a pending revert never starts a step.
- recordReattach is fenced on the step as seen and on its run still being at that state with no Revert pending, so a re-attach recorded by a stale Orchestrator cannot land.
- recordAgentCommands writes only while the step still runs at the state it was seen at and its run is there with no Revert pending, fencing out stale writers.
- claimRevert pins a revert claim only when the run is still at fromSeq and no claim is pending, and does not move state; the move happens later in finishRevert, so a crash between leaves a recoverable claim.
- finishRevert clears the claim, makes the move with head_sha set to the claimed sha and records the pushed event in one step, so a revert's completion is atomic.
- Every move bumps state_seq; any move except to OPEN_PR or DONE drops the run's stake grades because a grade holds only for the commit going to the PR; a pending Revert refuses every move.

## `apps/backend/test/fakes/durable-sandboxes.ts`

- For Orchestrator-restart e2e specs (#282) sandboxes are directories under one state folder and Claude turns run as real sh process groups, so they survive SIGTERM/SIGKILL of the server and a second server on the same folder re-attaches, as with real sandboxes.
- A background command's status is derived from its files: running while its shell lives with no exit code; codes 128+ map to a signal (-1) as execd reports; a vanished shell with no code was killed.
- isAlive rejects non-positive pids because kill(0) would signal the caller's own process group; only a positive pid names a sandbox process.
- Tests must call killAgents in cleanup because a stopped server deliberately leaves its agents running, mirroring real sandboxes.
- The stand-in claude program is written to a temp file and renamed over the old one, so a turn starting concurrently always reads a whole program, never one being rewritten.
- The fake runs the sandbox input extraction locally but skips the real command's global git safe.directory setting, which must not change the host's git config.
- A Claude turn runs in its own shell and process group with no pipe to the server, so it continues when the server stops; a wrapper shell writes its exit code to the state folder.

## `apps/backend/test/fakes/local-sandboxes.ts`

- The step-test sandbox fake answers the HTTP requests of the real OpenSandbox client, injecting faults as a real server would so the client classifies them; background command status lives in the fake, not the client, so a new Orchestrator can read it.
- Server faults include a 'drop' that resets the connection after the server took the request, so tests cover a background command that started but returned no id.
- A held turn can die (OOM kill: status is a signal's, no work done) or be lost (execd restart: status 404), so tests cover both ways an agent vanishes inside a live sandbox.
- An unreachable-server fault throws TypeError('fetch failed') from fetch itself, as a refused connection does, so the real OpenSandbox client classifies it as a transport failure.
- The fake's command status adds an error field for any non-zero exit code, matching execd, so the client's status parsing is exercised as in production.
- A before hook can replace a command's result; for a Claude command the turn then ends with that exit code, letting tests short-circuit agent runs.
- The fake routes the real client's endpoint lookup to the pending command by remembering it, relying on the client making that lookup synchronously first, so faults can be targeted per command.
- A non-transport error raised inside the fake is rethrown by the client call as itself rather than as the HTTP error that carried it, so test failures surface with their original error.
- Deleting a sandbox in the fake ends its background commands, so a held agent never does its work, matching a real sandbox delete.
- Restore creates a sandbox with no image because the snapshot holds it, matching OpenSandbox restore semantics.
- A dropped background call drops after the server took it: the fake starts the command but never returns its id, so tests cover the Orchestrator recovering a command it cannot name.
- Interrupting a command that is not running answers HTTP 500 and leaves its status unchanged, matching execd, so the client's handling of that refusal is tested.
- nextTurnEnd resolves when the next held agent ends or at once when none runs; a test clock's sleep waits on it so an Orchestrator waiting on a held agent does not consume the step's time while the test acts.
- When a test's agent callback throws, the fake records exit code 1 and raises that error on the next call to the sandbox, so test bugs surface instead of passing as agent failures.
- The fake runs the sandbox input extraction locally but skips the real command's global git safe.directory setting, which must not change the host's git config.
- holdNextTurn holds the next Claude turn mid-run until finish(); the agent continues in the sandbox even if the Orchestrator that started it dies, as a real one does, letting tests cover restart re-attachment.

## `apps/backend/test/fakes/waiting-clock.ts`

- The WaitingClock test fake keeps time in whole milliseconds and advances at least 1 ms per sleep: fractional-ms time cannot advance by sub-precision sleeps, so a wait would never end and, since no sleep yields, no test timeout would fire.

## `apps/backend/test/guardrails.test.ts`

- The hard core guardrails are pure checks no route choice may bypass, so each fails closed: a value a check cannot read counts as a violation, never a pass.

## `apps/backend/test/helpers.ts`

- listenFirst binds a free port before building the app, because the dashboard needs its public URL at build time; probing a port then closing and rebinding it lets another process take it in between (#238).

## `apps/backend/test/ocr-review.test.ts`

- A shadow code review's artifact is saved only in the local data dir and never added to evidence_files, so shadow results are never pushed to GitHub.

## `apps/backend/test/ofs-automations-engine.test.ts`

- Engine-level automation tests use the real engine, step handlers, Postgres and an on-disk git remote, faking only GitHub, OpenSandbox and Claude Code, so they prove operator-visible run records regardless of tick count.

## `apps/backend/test/ofs-conformance.test.ts`

- The step-test sandbox fake (LocalSandboxes) is driven through the real OpenSandbox client by answering its HTTP requests, so injected faults are classified by the real client; background command status lives in the fake so a new Orchestrator can read it.
- The sandbox fake's `drop` fault simulates a connection reset after the server accepted a request, so a background command starts but its id never reaches the caller; this exercises the client's lost-start recovery.
- In the sandbox fake, AgentTurn.die simulates an OOM kill (status becomes a signal and the agent never works) and AgentTurn.lose simulates an execd restart (status lookups return HTTP 404); tests use them to cover sandbox-side agent loss.

## `apps/backend/test/ofs-corpus-normaliser.test.ts`

- The sandbox fake mirrors execd: a finished command's status carries an `error` field for any non-zero exit code and none for exit 0.

## `apps/backend/test/ofs-corpus-run.test.ts`

- Errors raised inside the sandbox fake (not transport faults) are stashed per sandbox and rethrown by the client wrapper as themselves, so tests see the original error rather than the HTTP 500 that carried it.

## `apps/backend/test/ofs-unsupported.test.ts`

- The sandbox fake's `drop` fault simulates a connection reset after the server accepted a request, so a background command starts but its id never reaches the caller; this exercises the client's lost-start recovery.

## `apps/backend/test/open-factory-spec.test.ts`

- The sandbox fake mirrors execd: interrupting a command that is not running is refused with HTTP 500 and leaves its status unchanged.
- LocalSandboxes.nextTurnEnd lets a test clock's sleep wait for a held agent to end, so an Orchestrator polling a held agent does not burn the step's time budget while the test acts.
- The sandbox fake's input extraction omits the real command's global `git config safe.directory` change, because the fake runs on the test host and must not alter the host's global git config.
- A held agent turn in the sandbox fake keeps running even if the Orchestrator that started it dies, as a real sandbox agent does, so restart and takeover can be tested; several holds are taken in order, one per turn.
- Every defining object in the Open Factory Spec schema is strict: additionalProperties is false and only `x-` extension keys (with any value) are allowed; no other patternProperties may widen an object.

## `apps/backend/test/opensandbox.test.ts`

- The execd endpoint OpenSandbox returns names an internal host only the server can reach, so the OpenSandbox client keeps its own base URL and uses only the endpoint's path and headers.
- OpenSandbox client sandbox deletion is best-effort: HTTP errors and refused connections are logged, not thrown, so sandbox cleanup never fails the caller (a missing sandbox, 404, is treated as already deleted).
- The execd command-status responses faked in OpenSandbox client tests reproduce what a spike against OpenSandbox execd release-1.2.0 observed, the version the client is written against.

## `apps/backend/test/question-waits.test.ts`

- A Question wait's sandbox snapshot is kept until the resumed step ends, not deleted when the resume starts, so a retry of the resumed step can restore from it again.

## `apps/backend/test/reattach-decision.test.ts`

- After an Orchestrator restart, decideReattach never re-attaches a workflow step running in the core OPEN_PR or GRADE phases, but does re-attach a Foreman follow-up step that runs while the run sits in either phase.

## `apps/backend/test/reattach-edge-cases.test.ts`

- A command-status read made while waiting on an agent passes the step's remaining time as its abort bound, so a read the sandbox server stalls on can never outlast the step's time budget.
- In the VERIFY step, the factory's own checks (the definition's test command and done check) are facts that override the agent's verdict: if they fail, the step fails even when the agent reported a pass.

## `apps/backend/test/reattach-harness.ts`

- In the re-attach test harness, an Orchestrator's clock sleep waits until the held fake agent ends, as a real Orchestrator waits in real time, so its status reads do not spend the step's time budget while the test acts; tests may replace onSleep.

## `apps/backend/test/registry.test.ts`

- The registry identifies a registered repository by GitHub's repository id, not its name, because GitHub keeps the id across renames.

## `apps/backend/test/remove-tmp-dirs.ts`

- Per-file temporary directories are removed in afterAll, not per test, because module-level and beforeAll fixtures may be shared by every test in the file.

## `apps/backend/test/require-db-in-ci.ts`

- The Vitest global setup fails when CI is set without FACTORY_TEST_DATABASE_URL, because dbTest otherwise turns into test.skip and CI stays green while proving nothing about Postgres.

## `apps/backend/test/restart-takeover.test.ts`

- The restart takeover test runs the factory's own parts for real (engine, step handlers, redaction, Postgres, git remote) and fakes only GitHub, OpenSandbox and Claude Code, killing the process while OPEN_PR waits for CI.

## `apps/backend/test/rework-limit.test.ts`

- Per-Stage rework counts live in Postgres and each send-back is counted per run in the same transaction as the move that sends work back, so a refused move counts nothing (#185).

## `apps/backend/test/run-controls.test.ts`

- Run-control tests use the real Engine, Postgres and an on-disk bare git remote, faking only GitHub (counted, to prove no writes), OpenSandbox and step handlers; every push targets a throwaway tmpdir bare repo, asserted before acting.

## `apps/backend/test/sandbox-snapshot.test.ts`

- A paused step's wait snapshots and deletes its sandbox; the resumed step restores a sandbox from the snapshot and continues the Worker's session with claude --continue (ADR 0002).

## `apps/backend/test/serve-shutdown.test.ts`

- On SIGTERM/SIGINT serve waits until no push holds a lock, so a branch is never left half-pushed, then closes the database pool; it does not wait for running agents because the next Orchestrator re-attaches to them.

## `apps/backend/test/setup.test.ts`

- The setup page's loopback-only binding is tested by connecting to 127.0.0.2: Linux routes all of 127.0.0.0/8 to loopback, so a server bound to every address answers there while one bound to 127.0.0.1 does not.
- Continuation: a server bound to all addresses answers on 127.0.0.2 but one bound only to 127.0.0.1 does not, which is how the test proves loopback-only binding.

## `apps/backend/test/stakes-harness.ts`

- The stakes test setup lives in a shared harness split out of stakes.test.ts so vitest can run the stakes suites in parallel files.
- The stakes suites raise vitest's test timeout to 30 s because each test runs several IMPLEMENT steps with real git work.
- withStakes swaps the definition's npm test for sh run-tests.sh, matching world(), because the copied config replaces the world's and a real npm process in VERIFY takes tens of seconds on a busy host.

## `apps/backend/test/step-harness.ts`

- The step-handler test harness uses a real local git remote, real Redactor and real definition, and fakes only OpenSandbox (commands run in a local directory), Claude Code and GitHub; importing it sets Claude credentials in the environment and loads the definition.
- The GitHub token must never reach a sandbox: no command, environment, sandbox creation spec or text file in the sandbox may contain it. Step tests check every one.

## `apps/backend/test/tmp-dirs.ts`

- The tmp-dirs module must not import Vitest because plain Node also loads it through the E2E server's fakes; its Vitest hooks live in the separate remove-tmp-dirs setup file.

## `apps/backend/test/triage.test.ts`

- A step sandbox's egress allowlist is exactly the core allowlist plus the factory definition's network policy allowed hosts, nothing else.
- The triage step's sandbox inputs are the ticket, the result schemas, the skills and the repository at the base commit.

## `apps/backend/test/validate-schemas.test.ts`

- The definition validator must reuse Ajv instances: each new Ajv rebuilds the JSON Schema meta-schema, about 14 ms of CPU, so a test counts Ajv constructions to catch regressions.

## `apps/backend/test/validate.test.ts`

- A 0.1 definition rejects at load every key of the earlier definition format, and the error names the retired key, rather than silently ignoring it.

## `apps/backend/test/verify.test.ts`

- Redaction applies to text evidence files only; media evidence such as PNG screenshots is stored as is, without redaction.

## `apps/backend/test/wait-lifecycle.test.ts`

- A waiting run keeps exactly one sandbox snapshot (ADR 0002, #178, #190): Stop and Continue keep it, any run control leaving the wait or the run ending deletes it once, and the 7-day wait timeout excludes factory downtime like every other timeout.
- Factory downtime is recorded by the next heartbeat: a gap between heartbeats longer than DOWNTIME_GAP_S is stored as downtime and excluded from wait and step timeouts.

## `apps/backend/test/waits-harness.ts`

- Wait scenarios assert entering the wait as an explicit precondition with its own message, so a missing wait fails as the missing behaviour rather than as a confusing later assertion.
- Tests that jump the clock past a wait's timeout must write hourly heartbeats; otherwise the whole jump is stored as downtime and the wait never counts the days as running time.

## `apps/backend/test/with-postgres.sh`

- with-postgres.sh starts a throwaway Postgres on a random local port, exports FACTORY_TEST_DATABASE_URL and runs the command; it uses docker when reachable, else host Postgres server binaries (factory-test-initdb or /usr/lib/postgresql/*/bin), and removes the server on exit.
- The throwaway test Postgres runs with fsync, synchronous_commit and full_page_writes off, so creating and dropping a database per test stays fast on slow VM disks where tests otherwise hit vitest timeouts.
- The docker test Postgres keeps its data directory on tmpfs because on a busy disk initdb's flush of a new data directory alone outlasts the readiness wait.
- with-postgres.sh installs its cleanup trap before initdb so a failed start never leaves the temporary data directory behind.
- The host-binary test Postgres listens on TCP 127.0.0.1 only with no Unix socket, so it also runs in sandboxes where sockets in /tmp are not allowed.
- with-postgres.sh probes readiness with the node pg client the tests use, not pg_isready, because the CI runner ships only Postgres server binaries.

## `apps/backend/vitest.config.ts`

- Backend Vitest caps workers at min(6, CPUs) because each worker starts real git processes and creates Postgres databases; VITEST_MAX_WORKERS overrides the cap for shared hosts.
- In CI the backend Vitest testTimeout is raised to 30 s because CI runners share one host with each other and the factory; a 0.5 s test has taken over 5 s there (#238), so the timeout only catches hangs.
