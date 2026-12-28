---
status: accepted
---

# Run engine and storage decisions

These decisions about the run engine, its storage, events and scheduling were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `apps/backend/src/adapters/schedule.ts`

- Each cron firing is a ticket with ref schedule:<automation>:<YYYYMMDDTHHMMZ>, the run's idempotency key, so one run starts per firing regardless of polls or restarts. Firings inside the grace window each run; older missed firings are dropped, not replayed. Scheduled runs have no issue.
- ScheduleIntake.poll returns one ticket per firing in each automation's grace window, oldest first; deduplication is left to the engine, which starts a run only for a ref without one.
- A scheduled run has no issue, so comment() drops the comment and returns the ticket URL; the run remains visible on the dashboard instead.

## `apps/backend/src/blueprint.ts`

- Every blueprint lookup fails closed: an undeclared Stage, Worker, Runner or Skill throws, and a value matching no declared route chooses nothing, so the engine never guesses where a run goes.
- reworkLimitOf throws on a rework_limit the schema refuses, so an invalid limit never silently loads as no limit.
- selectRoute needs no choice for a single-route stage; otherwise the Worker's choice must be a declared route target, and anything else throws so the engine never guesses where a run goes.
- In OFS target resolution, an outcome naming a sibling stage in the same parent scope goes to that stage, and `end` always completes the scope.
- A stage's result kind follows its Worker's role: triage decides the ticket's fate, plan is a plan, implement a committed change, verify a verdict, stage only reports. grade belongs to the core Grading phase, never to a blueprint stage.
- A stage sandbox's Skills are ordered: repo-wide Skills, the Worker's own, then those the stage and Worker reference.
- referencedSkills are only the Skills the stage and its Worker name explicitly; the prompt tells the Worker to use these, while the sandbox may hold more.
- GRADE is a core phase between verification and the PR, never a blueprint stage, so definitions cannot declare or reroute it.

## `apps/backend/src/cron.ts`

- Cron follows classic cron: day-of-week 0 and 7 are Sunday; restricted day-of-month and day-of-week fire on either. A time skipped by spring-forward does not fire that day (never shifted). `@every Nm` fires on the UTC epoch grid regardless of timezone.
- @every intervals are accepted only when they divide a day and are canonicalised to minutes; they fire on a UTC grid anchored at the epoch so restarts and daylight-saving changes never move a firing.
- Supported descriptors are @hourly, @daily, @midnight, @weekly, @monthly, @yearly, @annually and @every with minutes or hours dividing a day; anything else returns a problem string.
- Fall-back detection checks whether the same wall-clock time occurred 60 or 30 minutes earlier (covering half-hour DST zones), identifying the second of two instants sharing one local time.
- firingsInGrace: firings missed beyond the grace window are dropped, not replayed. A fixed hour fires once per wall-clock time (first occurrence on fall-back) and not at all when spring-forward skips it. @every ignores timezone.

## `apps/backend/src/ctx.ts`

- Incident issues open with labels so an automation routing by one of them picks the incident up for automatic handling.
- An incident is fixed only when closed by a merged PR or a commit (recorded commit); closed any other way (not planned, by hand) leaves the escalated run to a person.
- IncidentTracker.file is idempotent per key; `since` is no later than the first attempt so an issue whose creation response was lost is found among issues changed since then.
- contains returns false, not an error, when either the commit or the revision is not a commit in the repository.
- A factory without an incident tracker leaves its incident events pending rather than dropping them.
- An escalated run with an incident resumes automatically once the running core commit (FACTORY_REVISION, set by the image build) contains the incident's fix; without a revision none resumes by itself.
- The push broker is the only path from a run to its GitHub branch: it owns workspaces, the Revert claim and the push lock.
- An Orchestrator restart re-attaches running steps to their sandboxes by default; FACTORY_REATTACH=0 turns that off as a kill switch.
- A StepExecutor runs one claimed step to its end and writes only its own step row (status, outcome, error, artifacts); the engine reads that row on its next tick, keeping engine and step handlers decoupled.
- OpenSandbox's execd reports a command ended by a signal (kill, interrupt, timeout) with exit code -1 and an error such as 'signal: killed'; callers must read error, not just exitCode.
- commandStatus returns null when the sandbox server does not know the command id (e.g. after a server restart), distinct from a failed call.
- interruptCommand also kills child processes, and interrupting a command that already ended is not an error, so callers can interrupt unconditionally.
- A Claude gateway replaces api.anthropic.com as Claude Code's request target, with its own accepted key.
- Harness host secrets reach the sandbox runner only through HarnessCredentials (default HOST_CREDENTIALS), so step code never reads the environment or host files directly and tests can inject credentials.
- A Claude gateway counts only when both its URL and token are set; otherwise the subscription token is used.
- The agy OAuth token file may not exist on the host; the runner checks for it rather than HarnessCredentials guaranteeing it.

## `apps/backend/src/db.ts`

- installation_id is BIGINT, which the pg driver returns as text, so queries cast it to float8 to get a number.
- repo_id is BIGINT, which the pg driver returns as text, so queries cast it to float8 to get a number.
- Run.factory is the definition's name and decides which factory's engine owns the run.
- A Revert claim (revert_pending) stays set while the branch reset is pending and is cleared only by finishRevert or releaseRevert.
- Each Revert claim has a unique token that names the event recording its push, making the push idempotent.
- The Revert push is leased to expected_head: it goes through only while the remote branch is still at the run's head when the claim was taken.
- A Revert claim fences state moves from the state_seq it was taken at.
- A Stage comment the Code host refused for good is recorded apart from the Worker's result so delivery failure doesn't corrupt the outcome.
- An agent command is recorded without an id before it starts and gets its id once the server returns it, so an id-less entry marks a start with unknown outcome; turn counts from 1, relaunch is 0 for a launch and n for the nth relaunch.
- Attachable stakes store rule and check already redacted, while content_hash is computed from the raw file.
- A stake attachment snapshots rule and check at attach time and does not follow later edits of the stake file.
- A new run may continue an earlier run's branch (its Workspace); with no branch given, the run names its own branch when it first pushes.
- A registration's repo name is only the name last seen and changes on rename; repo_id is the stable identity.
- repo_id is null only for registrations created before ids were recorded, until the registry poller fills it in; code must tolerate null meanwhile.
- Of a connect draft, only its opaque id leaves the factory (as GitHub's state); owner login and other fields stay server-side.
- createRun with `after` creates the run only if that id is still the issue's latest run, returning null when another run came first, so concurrent starts for one issue cannot both win.
- runForIssue scoped by factory answers schedule refs for that factory only (see scopeOf); other refs, or no factory, answer across the whole database.
- updateRun writes fields and their events in one transaction so both land or neither does (transactional outbox).
- clearWait clears a finished wait's snapshot and reply only while the run is still in the same Stage visit (same state_seq).
- move with fromSeq applies only if the run is still at that state_seq (optimistic concurrency); events are recorded in the same transaction only when the move applies; rework adds one send-back to that Stage's count.
- claimRevert pins a pending claim only when the run is at fromSeq and no claim is pending, without moving state; while a claim is pending move() refuses.
- finishRevert clears the claim, makes its move with head_sha set to the claimed sha and records the event in one transaction, only if the token is still the pending claim.
- releaseRevert drops a claim whose push was refused without changing the run's state or head.
- createStep creates a pending step for one try only while the run is still at the named state and state_seq with no Revert pending, otherwise null; an existing step for that try is returned unchanged (idempotent).
- updateStep only changes a running step; otherwise it returns false and changes nothing.
- recordCommentDelivery is fenced like recordAgentCommands: only for a running or succeeded step whose run is still in the same visit (state_seq) with no Revert pending, so a Move or Rewind keeps the history it made.
- interruptStep only interrupts a running or pending step; an already-ended step is left unchanged.
- completeStep records an end only for a running step, so a step ended by another path cannot be overwritten.
- recordReattach is fenced on the step as the decision saw it: same sandbox, state, state_seq and re-attach count, and the run still there with no Revert pending; otherwise nothing changes.
- recordAgentCommands is fenced like recordReattach: only while the step still runs at the seen state and state_seq and its run is still there with no Revert pending.
- A failed event delivery is counted and its error kept, leaving the event pending for retry.
- recordIncident is idempotent per key: recording the same key again changes nothing.
- Only incidents whose run is still ESCALATED at the escalation's state_seq and is still its ref's latest run wait for a fix; a run replaced by a retry or new run waits no more.
- attachStakes acts once per run: it starts schedules for new stakes, restarts stuck stakes whose rule or check changed at learning, skips stuck ones, and attaches due stakes (enforced while learning/relearning, unaided in review). Later calls change nothing.
- Stake schedules and grade history keep rows for stakes whose file was deleted, so history survives stake removal.
- recordGrades stores grades only if the run is still in the same GRADE state (state_seq); otherwise nothing is stored.
- scheduleStakes moves each stake's schedule once per run, only while the run is still in OPEN_PR; a stake whose schedule another run moved after this run took it keeps that newer schedule.
- Heartbeats record engine uptime; a gap longer than gapS seconds is stored as downtime so timeouts count only time the factory was running.
- Adding a connection for an installation already stored keeps and returns the existing row unchanged (idempotent).
- targetRepoId is the GitHub id the definition's repo name meant when the factory first read it; the name may later belong to another repository but the id cannot.
- pinTargetRepo keeps the earliest recorded id for a factory's repo name, never overwriting it.
- Legacy GitHub runs without a repository id are claimed by the repository-name prefix of their ref, so they can be linked to a repository id later.
- followRepoRename rewrites issue_ref and the ticket of runs carrying a repository's id to its current name after a rename.
- addRegistration returns null when the repository is already registered under any name or letter case, using its id, so a rename or case change cannot register it twice.
- connectionDraft treats an expired draft as unknown, so the connect flow cannot be completed after its window.
- Access requests are looked up by GitHub login case-insensitively, matching GitHub's login semantics.
- recordAccessRequest stores a pending request only if none exists for the login (case-insensitive) and returns the stored row, so repeated sign-ins do not reset a decision.
- An access request can be approved or denied only once; deciding again returns already_decided.
- Time in a state counts only while the factory runs: wall time minus stored downtime (heartbeat gaps), so a suspended or stopped host does not use up a timeout.
- JSONB parameters are always sent as JSON text, so null is the JSON value null and arrays stay JSON arrays rather than becoming Postgres arrays.
- Run uniqueness scope: schedule refs are unique per factory because two factories may share an automation and each keeps its own run per firing; issue refs are unique across the database because factories working one issue share one branch.
- pg returns an array of results for a multi-statement simple query; exec returns no rows in that case.
- Migration copies push, pull_request and notification rows from the old effects table into events as already delivered (never resent), with deterministic ids computed in code because Postgres lacks UUID v5 without an extension; rows of deleted runs get no event (FK).
- A Restart of a terminal run inserts its replacement without moving the original run, and marks the approved follow-up decision in the same transaction.
- insertRunOn with `after` inserts only if `after` is still the ref's latest run in its scope, writing nothing otherwise, so concurrent starts cannot both succeed.
- A transaction-scoped advisory lock on the ref (with scope) serialises run creation for one ref, so two callers cannot both observe the same latest run.
- Events are idempotent by a deterministic id from run, kind and subject; inserting an existing event leaves it unchanged.
- Events use clock_timestamp() rather than now() so events written in one transaction keep their order (now() is fixed per transaction).
- Every move bumps state_seq and each step belongs to exactly one seq, which is what all optimistic fences check.
- A pending Revert fences every move, because the Revert's push decides the run's next state (finishRevert).
- A stake grade holds for the commit that goes to the PR and survives completion (OPEN_PR, DONE); any other move drops it, so a fix attempt is graded again and escalated or rejected runs have none.
- Each Scope keeps only its latest session snapshot between Stages, and all snapshots are queued for release when the run ends.
- revert_pending is cleared to SQL NULL, not JSON null, because claimRevert tests for SQL NULL.
- Recovering follow-up decisions relies on the first move after a proposal being the only one that could pass its state_seq fence.
- createStep takes FOR SHARE on the run row so a concurrent move (FOR UPDATE) waits and none can land between the fence check and the insert.
- Completing a step with a session snapshot is fenced in a transaction: a concurrent Move must either see the snapshot or win the fence before the step records it, so no snapshot is leaked.
- recordReattach takes FOR SHARE on the run row like createStep, so a move (FOR UPDATE) waits for it.
- claimStep atomically moves a pending step to running, returning false when someone else already started it, so only one executor runs a step.
- stake_schedules rows are locked in codepoint order in both attachStakes and scheduleStakes to avoid lock-order deadlocks.
- recordGrades locks the run row FOR UPDATE to order it against move(), which drops grades when the run leaves GRADE.
- runsWithoutThread omits runs replaced by a newer run of the same issue (a retry): only the issue's latest run needs a person.
- getOrCreateRunThread uses two statements because, after waiting on a concurrent insert, only a new statement can see that row under READ COMMITTED.
- addCodeHostConnection uses two statements because, after waiting on a concurrent insert, only a new statement can see that row under READ COMMITTED.
- recordAccessRequest uses two statements because, after waiting on a concurrent insert, only a new statement can see that row under READ COMMITTED.

## `apps/backend/src/engine-actions.ts`

- Restarting a run takes an optional workspace choice; when the operator gives none, the new run starts where the factory definition's runs.new.workspace setting says.
- Besides operator actions, an engine exposes continueFixed: the engine itself performs a Continue, as an operator would, when the fix for a run's incident has been deployed.
- Operator actions run against a narrow EngineActionHost interface rather than the Engine itself, so every run state move stays owned by the Engine.
- Operator actions are routed to the engine of the run's factory, which alone may move that run; a run belonging to no loaded factory is refused as not found.
- The run-action router reads the engines array live on every call instead of snapshotting it, because factories can start while the process runs and the array grows.
- Each engine's run actions refuse runs of another factory as not found: another factory's run is only that factory's engine to act on.
- An operator's text is posted on the issue as the factory's own comment, the record GitHub keeps. The run has already stored the text and moved on, so a failed post is logged and reported to the caller as not recorded, never raised.
- When an operator's Continue or Rerun targets OPEN_PR while unaided attachments are ungraded, the run goes through GRADE first, because opening the PR without grades would omit the lapses and schedule none of the stakes.
- An operator rewind/rerun with revert on a run with a branch makes the push broker reset the factory branch to the step's baseline, push, and move atomically, the pushed sha becoming head_sha. Without a branch the sandbox stops then the move is made. A refused target or push leaves the run unmoved.
- After a Revert, whose move commits inside the push broker's transaction, the wait snapshot that move spends is deleted by the caller exactly once, only after the commit.
- A revert on a run without a branch has nothing to reset but still stops the sandbox before the state move; a non-revert move stops the sandbox only after the move.
- Operator answers and replies are redacted before use, since an operator may paste a secret: both the stored text and any key derived from it come from the redacted text.
- Cancel is the one action allowed on an unfinished run stored without a definition format (otherwise read only), giving the operator a way to clear such runs.
- Cancelling a run stored without a definition format releases any pending Revert first, because the factory never finishes a Revert on such a run and a pending Revert fences every move.
- Restarting an unfinished run replaces it in one transaction (old run CANCELLED, wait snapshot reference cleared); the spent wait snapshot is deleted once, only after that commit.
- After a restart, entering the entry stage tolerates RunChangedError because the scheduler may already have moved the fresh run out of RECEIVED; that race is benign.

## `apps/backend/src/engine.ts`

- The engine interprets the blueprint as a run state machine; gates and questions release the sandbox while waiting, and the scheduler records every Move in Postgres so a restarted Orchestrator resumes each run from its last completed state.
- A gap of more than 120 seconds between ticks is treated as engine downtime (host suspended, factory stopped); the margin over the 5-second tick covers slow GitHub polls, and state timeouts exclude that downtime.
- Orphaned sandboxes are swept every 60 seconds because a sandbox nobody deletes keeps costing money until its own timeout.
- A waiting incident's issue is re-read at most every 5 minutes within a process, but a freshly started process reads every one at once, since a deploy (new process) is what brings the fix.
- An unfinished run stored before the definition format was recorded cannot be advanced, so it holds no concurrency slot, blocks no new run for its issue, is skipped by recovery, and can only be cancelled by an operator.
- Notice text parts are escaped for Slack, while links the factory builds itself are passed unescaped, so untrusted text cannot inject Slack markup but factory URLs stay intact.
- Slack mrkdwn treats only &, < and > as control characters, so escaping exactly those three is enough to render arbitrary text without markup.
- The last-sweep time starts at engine construction rather than zero because recover() has just reaped what a restart left, so the first periodic orphan sweep waits one full interval.
- Tickets are validated with Ajv strict mode off and formats treated as annotations, not assertions, matching jsonschema.validate behaviour the ticket schema was written against.
- After an Orchestrator restart each running step is either re-attached to its sandbox (its agent kept working) or interrupted to rerun uncounted, as reattach.ts decides; then every sandbox of this factory no re-attached step holds is deleted, before anything else runs.
- A re-attach plan marks the sandbox held even if the re-attach fence fails, so a step that did not start keeps its sandbox for the periodic sweep to judge instead of recovery deleting it.
- OpenSandbox may still be starting when the Orchestrator restarts, so recovery retries the sandbox listing with growing waits within a budget; if it never answers, recovery re-attaches nothing.
- Several factories may share one Docker host and see each other's sandboxes, so the engine filters by factory name and environment metadata before acting on any sandbox.
- Orphans arise because OpenSandbox's delete does not raise on failure, or a run moved on while its step ran. The sweep runs concurrently with steps, deletes only what sandboxIsLive says no step needs, logs per-sandbox failures and never throws.
- After reaping an orphan, its step is interrupted only if it ended with that sandbox or never recorded one; a step that holds a different sandbox keeps running.
- A running step without a recorded sandbox id is inside AgentSandbox.enter()'s creation window, so its sandbox counts as live and is not swept; enter() deletes it if the run moved, otherwise a later sweep catches it.
- Pending event delivery failures are only logged; a later tick retries, and runs never wait for event delivery.
- Thread repair runs in a finally block and logs its own failure, so a failed intake never leaves runs without a thread.
- When the target repository is not followed, the tick stops before any step, so no step reads or pushes under a repository name that may now belong to another repository.
- Reverts a crash left pending are finished before advancing runs, because the run's state waits on that Revert's branch push.
- Recovering a pending Revert stops the superseded sandbox before restoring the branch, as operatorMove does, so the old agent cannot push over the restored branch.
- Fixed-incident continuation runs after advancing open runs so a slow GitHub read never delays an active run.
- Fix commits missing from the running core are cached per process (as repository@commit) because a process's revision never changes, so re-checking them is pointless until a new deploy.
- An escalated run with an incident continues only when its issue was closed as completed by a merged PR or commit and the running core contains that commit; a run that moved since escalation, or an issue closed otherwise, is left to a person.
- Until the process has found the target repository by its stored id, the name in factory.yaml is untrusted because it may now belong to another repository; steps do not read or push until then.
- Runs stored before tickets carried a repository id are claimed by asking GitHub which repository their ref's name is (a renamed repository answers to its old name until another takes it) and recording that id, so a later rename carries them along.
- The target repository is followed by the id it had when first read, not the factory.yaml name, because GitHub renames and name reuse happen; intake, clone and push then use the current name and existing runs are renamed so no issue starts twice.
- A stored ticket's title, body and comments are redacted before the run stores them, like every other text the factory persists, so secrets in issues never reach the database.
- Engine.move is the only way a run changes state: one transaction that also writes run_states, applied only if the run is unchanged since it was read (optimistic concurrency), otherwise RunChangedError and no change.
- Engine.move is the single writer of run_states and redacts the reason there, whatever text the caller built it from, so no caller can leak a secret into state history.
- The fix credit ends on any implement entry (which spends it) and on any move out of the credit Scope's subtree, delivery phases included; Stop, Escalate, waits and Continue keep it.
- Thread repair scans runs by attention state rather than open runs, because ESCALATED is terminal and no other sweep revisits it; a run replaced by a newer run of its issue gets no thread.
- Run Thread creation happens after the move commits and never fails the move; failures are logged and the tick's repairThreads retries until the thread exists.
- advance() skips a run with a pending Revert: the run is held until the tick's recovery pushes the Revert's branch and makes its move.
- Under OFS 0.1, a completed Stage does not route itself; the enclosing Scope's driver routes after the Stage completes.
- When a step resumed from a wait ends, the wait snapshot it resumed from is spent regardless of what the step chose next.
- The routing Step shares the completed Stage's state sequence so recovering an interrupted routing turn keeps the Stage's completion instead of rerunning it.
- A plan Stage's result is stored together with the Transition the Foreman took, so later Stages can read where the plan led.
- A Stage's comment output is posted once per visit, keyed by state sequence; re-entry posts again. Retryable failures throw for the next tick; permanent refusals are recorded beside the Step (not in its result) for milestones, and routing continues.
- A permanently refused comment is recorded apart from the Worker's result so routing, the Foreman's input and the saved plan never depend on comment delivery.
- Route picking fails closed: an undeclared route or a target that is not a stage escalates the run, and nothing changes before the pick returns.
- Once a run has a change, routing into implement or back to an already-entered Scope costs a fix attempt; a Scope start's first entry is free (#334). A fix into a Scope grants a credit making its first inner implement entry free; resets and leaving the subtree end it.
- For rework counting, a Stage's earlier entries belong to the current visit only if they come after the latest entry into its parent Scope.
- enterImplement is the single implement-entry path for go() and enterStage(), so fix-attempt charging and fix-credit spending cannot diverge between routed and direct entries.
- An implement Stage entered by its Scope's start with no credit costs no fix attempt, because first entry into a Scope is forward progress (#334).
- The Transition to end delivers only with passing verification evidence bound to the head commit, otherwise escalates; then Grading runs when the run holds unaided attachments and OPEN_PR opens the PR, and no route may skip either.
- With several stages of a kind, the run's implement or verify stage is the one whose Worker last handled it for this run, else the first in blueprint order.
- A new commit invalidating the verdict triggers re-verification of that commit, and each re-verification counts as a fix attempt so the loop is bounded by max_fix_attempts; a deleted branch returns to implement via the normal fix loop.
- A run waits with no sandbox running: the sandbox snapshot is the wait record (wait_snapshot_id), written in the move. The step handler normally snapshots and releases; if its outcome names no snapshot the engine snapshots and deletes it; a run that moved keeps none (ADR 0002).
- A reply ends a wait by rerunning the asking Stage with the reply as feedback, in a sandbox restored from the snapshot so the Worker continues its session (claude --continue); a failed restore falls back to the step restoring itself; request and reply are stored redacted.
- If Stop or Cancel interrupted the step while its sandbox was being restored, recording the sandbox id fails and the restored sandbox is deleted, so an interrupted step never keeps a sandbox.
- Deleting an unused snapshot only logs failures, because a leaked snapshot costs disk space, not the run's progress.
- escalate's fields override the move's defaults so Continue's escalation of a stopped run can clear resume_state, which would otherwise name STOPPED.
- Escalating from a fixed wait clears resume_state so Continue cannot re-enter a wait that has no request record; gate waits keep their target.
- Escalation reasons are redacted before being truncated to 1000 characters, because cutting first could split a secret and store its start unredacted.
- A repeatedly failing step files an incident (factory failure) only when incidents.repository is set; text is rendered and redacted at record time. A run fixing an incident files without incident labels, for a person, to avoid an endless chain of incident runs.
- Interrupting a step on state exit is guarded in the database so a step that finished meanwhile keeps its outcome.
- Notices are recorded as notification events in the causing move's transaction and delivered later by the dispatcher once per key; the message is redacted and Slack-escaped before storage, with links built from parts.
- Lifecycle comments must not block the following move: a permanent refusal is logged and recorded beside the Stage's Step (unless one is recorded already); any other failure throws so the next tick posts again.
- Every issue comment is posted once per key and its body redacted before it leaves the factory, since it may contain agent text.

## `apps/backend/src/event-id.ts`

- An event's id is a UUID v5 of its business key (run, kind, subject), so recording the same fact twice writes one row. UUID v5 is implemented in-house (SHA-1 of namespace bytes and name, version and variant bits set per RFC 4122 4.3) rather than adding the uuid package.
- The event-id UUID namespace is fixed forever: changing it changes every event id and breaks deduplication against rows already recorded.
- Event ids hash a JSON array of run id, kind and subject rather than a concatenation, so one part cannot slide into the next and produce colliding names.

## `apps/backend/src/event-subscribers.ts`

- The engine bus subscribes only incident (filed via the incident tracker, which dedupes by key, then recorded) and notification (sent via the notifier read at delivery time, so a swapped notifier is used). Other kinds are read by the dashboard from the table. Notifications are at-least-once: a crash between send and delivered_at resends, since webhooks cannot be queried.
- With no incident tracker configured the incident subscriber fails and the incident event stays pending, so the deployment files it once a tracker is wired rather than the incident being dropped.
- A filed incident is recorded with the state_seq the escalation gave the run, because the run waits at that state for the incident's fix.

## `apps/backend/src/events.ts`

- Engine facts are written to the events table in the same transaction as the change that caused them (transactional outbox); the dispatcher delivers them on ticks at least once, so subscribers must tolerate duplicates, identified by the stable event id.
- An event id is derived from its run, kind and subject so one fact is always one row, making re-recording idempotent.
- A subscriber signals retry by throwing: the event stays pending and is delivered again on a later tick.
- The event bus has one subscriber per kind, and an event of a kind with no subscriber counts as delivered rather than piling up as pending.
- Dispatch delivers oldest first; a throwing subscriber gets attempts counted and its redacted error kept while the event stays pending, one failing event never blocks others, and store failures propagate.
- An incident event is filed as an issue in the incidents repository with the given labels exactly once per key, the key being the run plus the state sequence it escalated from.

## `apps/backend/src/guardrails.ts`

- Core guardrails are pure checks the engine runs before any dependent move or external effect, so no Worker-chosen route can bypass them; each fails closed (unreadable value is a violation) and only reports facts, leaving action to the caller.
- Protected-path globs use fnmatch semantics where * also matches /, so a pattern protects whole subtrees (broader, safer matching).
- The fix loop may retry only while attempts are under max_fix_attempts; at the limit the run escalates whatever the Worker asks.
- A Stage with no rework_limit is not capped by the rework check; the run-wide max_fix_attempts still bounds the fix loop.
- Verification evidence binds to the PR head: a verdict must name the head commit exactly; a verdict on another commit or naming none is refused.
- The factory's own tamper findings count against the change regardless of the verifier, and the verifier's tamper check must read exactly "clean".

## `apps/backend/src/reattach.ts`

- Whether a restart re-attaches a running step to its sandbox (spec #282, ADR 0005) is a pure decision in the manner of ADR 0003: it takes facts, not services, and returns a plan that engine recovery executes.
- A step whose agent command was recorded as starting but whose id never was may have an agent running that nobody can read or stop, so it is tracked explicitly and not re-attached.
- A step may be re-attached at most 3 times; the next restart interrupts it, so a step that crashes the Orchestrator cannot loop forever.
- OPEN_PR and GRADE steps are never re-attached: OPEN_PR runs no agent, and GRADE prepares its sandbox again before its agent runs.
- Re-attach rules are evaluated in order and the first matching rule decides between re-attach and interrupt.
- An operator action (Stop, Cancel, Rewind, Rerun) that moved the run or claimed a Revert wins over re-attach: the step is interrupted.
- A definition change since the step started may drop its stage or move it to another Harness, so the step is re-attached only if its stage still exists and still runs on claude.

## `apps/backend/src/records.ts`

- Run records are the JSON contract printed by scripts/run-record.sh and described by schemas/run-record.schema.json; this module must keep that shape.

## `apps/backend/src/registry-poller.ts`

- The registry poller periodically fetches and validates each registered repository's factory folder (definitions branch, else default branch) and starts valid engines in-process without stopping anything; name clashes are refused, and registration order (oldest first) decides.
- FACTORY_DEFINITIONS_BRANCH only selects where a repository's factory folder is read from (default branch when unset or absent); runs still target the repository's default branch.
- Registry passes run one at a time, and a failing pass is logged, never thrown, so polling continues.
- Definition sources are tracked by registration id, not name, and updated in place when GitHub renames a repository, so a running factory's watch keeps following it.
- A folder commit turned down on a source is remembered with its verdict and not fetched again from that source until the branch moves, avoiding repeated fetch and validation of a known-bad commit.
- The poller keeps one GitHub client per connection so each keeps its cached installation token across passes.
- A check snapshots the definition source when it begins and uses it for every request, while the running factory's watch reads the live selected source, so a mid-check rename or branch change cannot mix sources.
- A factory that ran before keeps running on its last good configuration when the branch head becomes invalid, and the head's validation reason is shown.
- A running factory stays on its commit; when the branch moves the poll only validates the new head in a scratch folder and reports it, and the factory's watch (not the poll) restarts it on a valid head.
- Registered repositories are looked up by id because renamed repositories keep it; registrations older than ids are looked up by name once and then get their id recorded.
- Whether the definitions branch exists is checked on every pass, so creating or deleting it takes effect without a restart.
- Each registration has exactly one source object, kept current in place, because a running factory's watch reads it on every poll.
- A repository GitHub cannot be asked about is marked unreachable without stopping the pass for other repositories.

## `apps/backend/src/registry.ts`

- The registry lists repositories visible to connected GitHub accounts and registers them; registering writes only to the factory database, never to the repository.
- Registration is refused with ids_pending while an older registration lacks a repository id, because until the poller fills it in the new request could be the same repository under a new name.
- After a registration is stored the poller is triggered immediately rather than waiting for its interval; the hook never throws, so registration succeeds regardless.

## `apps/backend/src/run-threads.ts`

- A run has at most one Run Thread; the store holds only the binding, and milestones are derived from the run's records on every read rather than stored.

## `apps/backend/src/run-views.ts`

- The run read model serves both the dashboard and the Foreman's read tools; everything stored passes through the redactor first, and it depends only on the database and run data directory so both can use it.
- Transcripts over 16 MB are refused rather than streamed, because the browser holds the whole transcript to pair calls with results and the Raw tab draws every line; an 80-turn step writes a few MB.
- Run summaries redact the ticket and PR link, which are agent- and issue-authored text, at this single point, so no route that lists or acts on a run can leak them.
- A succeeded verifier step whose verdict is not pass is shown as rejected, since it rejected the candidate.
- Timeline phases are ordered by when the run first entered them, so the blueprint, not code, decides order; STOPPED, outside the pipeline, goes last.
- Milestones keep state moves in recorded order, never re-sorted by time, because a clock that stepped back must not reorder them; the PR milestone follows the move into OPEN_PR, else is placed by time.
- Transcript and stderr files are served only if their path, after resolving symlinks, stays inside the run's own transcripts directory, and requests name the try, never a path, preventing path traversal.
- Transcript tool calls are cached by file and version (bounded to 1000 entries) because stored transcripts never change, so each is parsed once.
- Recorded reasons, outcomes and errors in run details can hold agent text, so they are redacted like everything else the factory shows.
- Text belonging to no loaded factory (or one no longer loaded) is passed through every loaded redaction policy, failing safe.
- A run's stored text is redacted with its own factory's policy and roles named after that definition's Worker; a run of a factory no longer loaded goes through every policy and keeps raw role names.
- The factory list is read live on each lookup because factories can start while the process runs and join settings.factories.
- If the definition no longer has exactly one Worker for a step's role, the dashboard falls back to the role recorded on the step instead of failing.

## `apps/backend/src/schedule.ts`

- The stake schedule implements SM-2 as Anki's v3 scheduler does, without fuzz, as a pure function: the caller reads and stores the schedule and supplies the time.
- Ease never falls below 130 percent, matching Anki's floor.
- A due stake gets an enforced attachment while learning or relearning and an unaided (active recall) attachment in review.
- Passing review intervals follow Anki's formulas for on-time and late reviews, crediting days late.

## `apps/backend/src/stakes.ts`

- A stake is a definition file stakes/<name>.md: the file name without extension is its identity, front matter holds check and suspended, and the markdown body is the rule text the agent reads.
- A stake's check takes the same two forms as a deliverable's verification: a criterion string judged by an agent, or { run } for a command.
- A stake's content hash covers only its rule text and check, ignoring suspended and YAML formatting, so suspending or reformatting a stake does not count as an edit that resets its schedule.
- A stake that reached the stuck lapse threshold restarts at learning only when its rule or check content hash has changed since, so editing a stuck stake is how it gets unstuck.

## `apps/backend/src/waits.ts`

- Per ADR 0002, a Worker's request for a person ends its step; the run waits with no sandbox running; the reply resumes the Stage in a sandbox restored from a snapshot where the Worker continues with claude --continue. waits.ts only reads; engine and step handlers make the moves.
- A move spends the wait snapshot when it ends the run or clears wait_snapshot_id; Stop and Continue keep it. The caller deletes the snapshot only after the move commits, so a failed move never loses it.
- A person's reply to a wait is kept as the resumed Stage's runs.feedback only until that Stage's step ends.
- The Worker's request text stored in a wait reply is redacted before storage.
- The person's reply to a wait (option, free text or approval) is redacted before it is stored and given to the Worker.

## `apps/backend/src/worker-session.ts`

- A named Stage output is looked up first in the outputs routing reads (dispatched child's outputs, the Stage's outputs, the implement Worker's outputs), then in the role result's own fields such as implement.summary or deliverable.
- Entry Stages of a Scope receive the Scope's inputs even when entered directly by a Run action rather than via the Scope's start route.
- A turn that routes to end must supply outputs for every enclosing Scope that ends without another turn, so the Worker is instructed to write them.
- A dispatched Worker running in a separate child session records the child run on its Step together with the handoff the parent Stage receives.
