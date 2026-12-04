# Proposal: an Orchestrator restart stops losing in-flight agent work

Status: proposal, decisions settled with the owner on 2026-12-01 (see **Decisions**). No code was changed. Date: 2026-11-30, revised 2026-12-01. Branch `t3/investigate-interrupted-implementer-run`.

Evidence notes (all under `spikes/`): [A](spikes/A_opensandbox.md), [B](spikes/B_claude_sessions.md), [C](spikes/C_stop_and_1_3_0.md), [D](spikes/D_third_party_recheck.md), [T1](spikes/T1_standin_disconnect.md), [T2](spikes/T2_session_file_writes.md), [T3](spikes/T3_snapshot_timing.md), [T4](spikes/T4_compose_recreate.md), [T5](spikes/T5_opensandbox_1_3_0.md), [X1](spikes/X1_server_restart_and_renew.md). The option names (a), (b), (c) are those of [`durability_options.md`](durability_options.md).

## Recommendation

Terms are those of `GLOSSARY.md`: **Orchestrator**, **Orchestrator restart**, **Re-attach** (added on 2026-12-01).

**Make an Orchestrator restart not end a step whose sandbox is still alive, and let the new Orchestrator re-attach to the agent that is still running there (option a).** Four changes, one additive column, no new service:

1. `Engine.recover()` re-attaches a running step that holds a live sandbox instead of interrupting it and deleting its sandbox. It interrupts only the steps whose sandbox is gone (today's behavior, kept as the fallback). Who wins is decided by a pure function, as [ADR 0003](../../docs/adr/0003-the-engine-decides-in-pure-functions.md) requires (see **The re-attach decision**). A re-attached step stays the same step and the same try, and records each re-attach in a new `steps.reattaches` column that the dashboard shows as a history line.
2. `AgentSandbox.claude()` runs the agent so that its outcome is left in files in the sandbox (a pid file and an exit-code sentinel per turn), and can wait for, or collect, a turn that was started by the previous process.
3. `cli.ts` handles `SIGTERM`: stop the loops, let an in-progress push finish, exit.
4. `deploy/docker-compose.yml`: `stop_grace_period: 60s` on `factory`. **No drain step.**

What I do **not** recommend now, and why:

| Option | Why not now |
|---|---|
| (b) snapshot at `SIGTERM`, resume with `claude --continue` | This factory's implementer sandbox holds a full `bun install` (the `linux-small` runner's `setupCommands`). T3: with 1 GB / 69,576 files in the sandbox a snapshot takes 92 to 96 s and the container is paused 88 to 94 s (1.2.0 and 1.3.0 alike), and it needs about 1.4 GB of disk. The default grace is 10 s (T4). A hard crash skips any handler. It stays right for waits ([ADR 0002](../../docs/adr/0002-waits-snapshot-the-sandbox.md)), not for restarts. |
| Drain step (wait for running steps before recreating the container) | A step runs up to its state timeout, so a drain can hold a deploy for hours, and compose gives the old container only `stop_grace_period` anyway (T4: SIGKILL exactly at the grace). Re-attach makes it unnecessary. |
| (c) periodic checkpoints (session file, bundle copied out) | Only matters when the sandbox itself is lost (Docker host reboot). Not needed for orchestrator restarts. A follow-up if host loss matters. |
| Third-party durable-execution tools | They persist results of finished steps or replace OpenSandbox; none resumes inside one long call ([`durability_options.md`](durability_options.md), spike D). |

**What this changes for the incident that started the work.** The orchestrator container was recreated at 14:16:06 while `implementer try 2` ran (4 m 6 s). Today `recover()` marked the step `interrupted`, deleted the sandbox, and `retry` started try 3 from the last pushed head, losing the run's uncommitted work. After the change the new container finds the step `running` with sandbox `sb`, `sb` still alive (X1, T1), renews nothing, re-attaches, and the same step finishes.

## Decisions

Settled with the owner on 2026-12-01 (product decisions) or chosen by the author (implementation, marked *impl.*):

| # | Decision |
|---|---|
| Scope | Re-attach covers an **Orchestrator restart** (deploy, crash, OOM, definition-change exit 75) and an OpenSandbox server restart. A Docker host or daemon restart interrupts the step and retries it, as today; checkpoints (option c) are a follow-up. |
| Approach | Re-attach. No snapshot at shutdown, no third-party durability tool. |
| Step identity | A re-attached step is the same step and the same try. Each re-attach is recorded and shown in the step's history: "Orchestrator restart at <time>; re-attached". |
| Deploy | No drain. `stop_grace_period: 60s`, only so a push in progress can finish. |
| Owner actions | An Owner or Member action (Stop, Cancel, Rewind, Rerun) wins over a re-attach: the step is not re-attached, and its sandbox is stopped as that action already does. |
| Design rule | The re-attach rules are a pure decision function ([ADR 0003](../../docs/adr/0003-the-engine-decides-in-pure-functions.md)). A third-party state-machine library is tracked separately in [#280](https://github.com/prumod/factories/issues/280). |
| Limit (*impl.*) | After 3 re-attaches of one step, the step is interrupted and retried. |
| Timeout (*impl.*) | The existing rule applies: a state timeout excludes stored downtime (a heartbeat gap over `DOWNTIME_GAP_S` = 120 s, `engine.ts:821`, `db.ts:116`). A deploy (about 30 s) is under the gap, so it counts. If a long outage lets the sandbox expire (TTL is wall time), re-attach finds it gone and the step is retried. |
| Rollout (*impl.*) | `FACTORY_REATTACH=0` turns it off. Staging first, accepted by a deploy during a real implementer step; then on by default. |
| Port collisions (*impl.*) | Separate change (open item 4). No issue filed yet. |
| Deploy triggers (*impl.*) | Unchanged: every push to `main` deploys. With re-attach the extra Orchestrator restarts are harmless. |
| Provider (*impl.*) | Claude steps only; `agy` steps keep today's behavior. |
| Goal rounds (*impl.*) | Restart from round 1 after a re-attach (bounded by time and `max_goal_rounds`). |

## What the evidence says (used below)

| Fact | Source |
|---|---|
| A foreground command in a sandbox survives the client being killed or the TCP connection dropped; its redirected output stays whole; a sentinel written by the same `sh -c` is readable from a fresh client. 2 of 2 with the real client, 4 of 4 shell-loop variants earlier. Real `claude -p` not run. | [T1](spikes/T1_standin_disconnect.md), [A](spikes/A_opensandbox.md) Q1 |
| A second exec, upload and download work next to a running foreground command. | [A](spikes/A_opensandbox.md) Q2 |
| Restarting the OpenSandbox **server** container does not stop sandboxes or commands (1.2.0 and 1.3.0). The orchestrator's in-flight call gets `ECONNRESET`, which says nothing about the agent. | [X1](spikes/X1_server_restart_and_renew.md) |
| Claude appends 1 to 11 whole lines per `write()`; 0 of 90 lines split. A kill inside a write could still tear a line. `--continue` and `--resume` tolerate a damaged tail. | [T2](spikes/T2_session_file_writes.md), [B](spikes/B_claude_sessions.md) |
| Snapshot of an implementer-sized sandbox: 92 to 96 s, paused 88 to 94 s; repo-only: 4 s, paused 1.6 s. | [T3](spikes/T3_snapshot_timing.md), [T5](spikes/T5_opensandbox_1_3_0.md) |
| Compose waits the full grace before SIGKILL for `stop`, `up --force-recreate`, `down` (10.0 s default, 90.1 s with 90 s). A clean exit returns at once (5.2 s for a handler that takes 5 s). The new container starts only after the old one has exited. Today's factory has no handler, so it exits in about 0.3 s. | [T4](spikes/T4_compose_recreate.md) |
| 1.3.0 works with the factory's config (create, run, drop, snapshot, restore, delete); 2 restores of 17 failed on a random host-port collision (not version-specific). Not a prerequisite. | [T5](spikes/T5_opensandbox_1_3_0.md), [C](spikes/C_stop_and_1_3_0.md) |
| `execd` runs the command from `context.Background()`, not the HTTP request (source reading); `GET /command/{id}/logs` rejects foreground commands; the command id is only in the stream's `init` event. So the outcome must come from files. | [C](spikes/C_stop_and_1_3_0.md), [A](spikes/A_opensandbox.md) |

## Changes by file and function

Line numbers are for this branch (`5e08a4d`).

### `apps/backend/src/engine.ts`

**`recover()` (L247-260).** New behavior, in this order:

1. List the factory's own sandboxes (`ownSandboxes()`, L263). If the list fails, retry with backoff for up to 60 s (the factory container starts only after OpenSandbox is healthy, but the first call can still fail). If it still fails, interrupt every running step as today and log; the sweep reaps the sandboxes later.
2. For each running step (`db.runningSteps`), gather the facts and call the pure function `decideReattach` (below). It returns `reattach` or `interrupt(reason)`. Re-attached steps are kept; every other running step is interrupted as today with the returned `error` text, so the dashboard says why.
3. Delete the own sandboxes that no adopted step holds (as today, minus the adopted ones).
4. For each re-attached step, append the time to `steps.reattaches` with a fenced update (only while the step is `running` and holds `sb`), call `startStep(step.id, { reattach: true })`, and log `step <id> re-attached to sandbox <sb>`.
5. Kill switch: `FACTORY_REATTACH=0` makes `recover()` behave exactly as today (steps 2 to 4 skipped).

### The re-attach decision (ADR 0003)

A new pure function, in its own folder next to `waits/` (for example `apps/backend/src/reattach/decide.ts`), with no database, clock or sandbox:

```ts
type ReattachFacts = {
  enabled: boolean;                 // FACTORY_REATTACH !== "0"
  step: { status; provider; state; state_seq; sandbox_id; reattaches: number };
  run: { state; state_seq; revertPending: boolean };
  sandbox: "present" | "missing" | "foreign";   // from ownSandboxes()
};
type ReattachPlan = { kind: "reattach" } | { kind: "interrupt"; error: string };
function decideReattach(f: ReattachFacts): ReattachPlan
```

Rules, first match wins:

| # | Condition | Plan |
|---|---|---|
| 1 | `!enabled` | interrupt, `orchestrator restarted` (today) |
| 2 | The step is no longer `running`, or the run moved off the step's `state` or `state_seq`, or a revert is pending. This is how an Owner action wins: Stop, Cancel, Rewind and Rerun all move the run or mark the step interrupted | interrupt, `orchestrator restarted` (the action already stopped the sandbox) |
| 3 | `provider !== "claude"` | interrupt, `orchestrator restarted` |
| 4 | `sandbox_id` unset or sandbox `missing` | interrupt, `orchestrator restarted; its sandbox was gone` |
| 5 | sandbox `foreign` (metadata mismatch) | interrupt, `orchestrator restarted` |
| 6 | `reattaches >= 3` | interrupt, `re-attached too many times` |
| 7 | otherwise | reattach |

Rule 2 restates `sandboxIsLive` (L311) as data, so the check and its tests need no database. The Engine executes the plan: the fenced `reattaches` append and `startStep`, or `interruptStep`.

**An Owner action after the re-attach started** (the Orchestrator is back and the step is waiting on its agent): the action runs as today, so `killCurrentSandbox` stops the sandbox and the run moves. The re-attached handler then sees a transport error or a dead pid, and its next fenced write (`recordSandbox`, `updateStep`, the push) fails with `Superseded`, as for any step whose run moved. No new code path.

**`startStep` (L330)** takes an optional `{ reattach?: boolean }` and passes it to `ctx.execute(ctx, stepId, opts)` (`StepExecutor`, `ctx.ts:56`).

**`sweepSandboxes` (L275) and `sandboxIsLive` (L311): no logic change.** An adopted step is `running` and holds its sandbox, so the sweep already skips it. Add a regression test only.

**`retry` (L912) and `driveStep` (L862): no change.** An `interrupted` step still gets `retry(run, step, false)`: a new step `try + 1`, a fresh sandbox, the full stage prompt, checkout of the last pushed head. That is the fallback when the sandbox is gone, and it is uncounted toward `max_step_retries`, as today.

### `apps/backend/src/steps.ts`

- `sandboxEntry(run, step, reattach = false)` (L137): `if (step.sandbox_id) return reattach ? { adopt: step.sandbox_id, reattach: true } : { adopt: step.sandbox_id }`. `execute` passes `opts.reattach` through.
- Every handler's `if (!sb.restored) await sb.loadInputs(...)` (e.g. `doRead` L167, `runImplement` L351) becomes `if (sb.needsInputs)` (see below).
- **`runImplement` (L326-452), push-already-done guard.** On a re-attached step, before `COMMIT_AND_BUNDLE`, compare `git rev-parse HEAD` in the sandbox with a fresh read of `run.head_sha`. If equal, the previous process already pushed (it died between `updateRun(head_sha)` at L409 and recording the step outcome); skip to the `bundled` outcome with `headSha = run.head_sha` instead of reporting `NO_CHANGES` (the re-read `start` would equal `HEAD`). Without this guard that window turns a pushed step into `no_changes`.
- `COMMIT_AND_BUNDLE` (L198) is already safe to run twice: after a commit, `git diff --cached --quiet` is true and the bundle is rebuilt.

### `apps/backend/src/sandbox-runner.ts`

- `SandboxEntryOptions` (L177-183) gets `reattach?: boolean`. `LiveSandbox` (L248) gets `reattached`, **separate from `restored`**. This matters: today `restored` makes `claude()` use `--continue` and `rm -f result.json` (L516-517), which would delete the result of an agent that already finished.
- **`restored` on a re-attach is derived from the run, not from adopting.** `LiveSandbox.restored` stays true only when `run.wait_snapshot_id` is set and `waitReplyOf(run.feedback)?.stage === step.state` (the condition `sandboxEntry` L139 uses for `restoreFrom`). Otherwise a step resumed from a wait (a restored sandbox, `--continue`, the wait-reply prompt in `firstPrompt` L126) that restarts before its first launch would start a fresh session with the stage prompt.
- **Loop guard: none here.** The count lives in `steps.reattaches` and `decideReattach` rule 6 enforces it before `enter()` runs. A step that crashes the Orchestrator on every collect is interrupted on the fourth Orchestrator restart, and `retry` runs as the fallback.
- `enter()` (L338): on `reattach`, `startedMs` is set so that `remainingS()` (L490) and the `timeout` passed to the agent (L518) equal the step timeout minus `runningAgeS` (wall time since the state was entered, minus stored downtime; the same clock the engine's timeout check uses). (Today `startedMs` is the new process's clock.) The adopt branch already records `sandbox_id` and fences.
- `loadInputs` (L431) ends by writing `/workspace/.factory/inputs.done`. `AgentSandbox.needsInputs` = not restored and not (re-attached and the marker exists). A restart during setup (a `bun install` of up to 900 s per command) redoes `loadInputs`, which is idempotent.
- **`claude()` (L512-620)** is split into three parts. Collect (L569-619) is unchanged apart from the notes below.

```
claude(prompt, opts):
  att = this.reattachPending ? await attachState() : none      // consumed on the first call only
  this.reattachPending = false
  switch att:
    exited : r = { exitCode: <sentinel> }                      // no launch, no rm of result.json
    running: r = await waitTurn(att.turn)                      // poll, see protocol
    dead   : r = await launch(att.turn + 1, resumePrompt, resume = true)   // at most 2 relaunches per step
    none   : r = await launch(nextTurn, fullPrompt, resume)    // today's path
  collect(r)                                                   // transcript, stderr, result.json, schema, wait handling
```

- `launch()` is today's foreground call (`this.sh(command, env, timeout)`). If it throws a **transport error** (connection reset, server unreachable, HTTP stream ended without a completion event; not a command that returned a non-zero exit code), it does not fail the step: it falls into `waitTurn(turn)`. "The call is only one way of waiting." This also covers an OpenSandbox server restart or a network blip with no orchestrator restart (X1), which today fails the step and counts toward `max_step_retries`.
- `rm -f result.json` moves from `claude()` (L517) into the wrapper (below), after the pid file is written, so file state is consistent at every instant.
- Round counting: goal rounds (`max_goal_rounds`, `runImplement` L363-375) restart from round 1 after a re-attach, and the first `claude()` call collects the **latest** turn in the sandbox. The loop still ends on a passing `doneCheck`, `max_goal_rounds` or `remainingS() < ROUND_MIN_S`, so a restart can add rounds, at most one per restart. Recording `rounds` evidence is less exact after a restart. A replay journal would fix that (open items).
- The transcript the host appends after each turn (L573-578) can be appended twice if the process died between the append and `updateStep` (L583). It is cosmetic.

### `apps/backend/src/claude.ts` (L25-41)

`command(prompt, model, maxTurns, effort, resume)` gets a turn number and returns the wrapper (still one foreground `sh -c`, as T1 tested):

```sh
unset ANTHROPIC_API_KEY; mkdir -p /workspace/.factory && cd /workspace/repo && {
  echo $$ > /workspace/.factory/turn-N.pid
  rm -f /workspace/.factory/result.json                  # only when this is a resume turn
  claude -p [--continue] <prompt> ... > /workspace/.factory/transcript.jsonl 2> /workspace/.factory/claude-stderr.txt
  rc=$?; echo $rc > /workspace/.factory/turn-N.exit.tmp && mv /workspace/.factory/turn-N.exit.tmp /workspace/.factory/turn-N.exit
  exit $rc
}
```

Transcript and stderr file names are unchanged. `exit $rc` keeps the call's own exit code, as today. `mv` makes the sentinel appear whole or not at all.

### `apps/backend/src/db.ts` and the dashboard

- `ALTER TABLE steps ADD COLUMN IF NOT EXISTS reattaches TIMESTAMPTZ[] NOT NULL DEFAULT '{}'`, the same additive pattern as `provider` (`db.ts:108`). `Step` gets `reattaches: Array<Date>`.
- `db.recordReattach(stepId, sandboxId, at)`: appends `at`, fenced on `status = 'running' AND sandbox_id = $sandboxId`; returns false when the fence fails (then the step is not started).
- Dashboard step Summary: one history line per entry, "Orchestrator restart at <time>; re-attached". The step keeps its status, try and duration (from `started_at`).

### `apps/backend/src/opensandbox.ts`, `ctx.ts`

No new client method is required. **Renew is not needed**: the sandbox TTL is the step timeout plus 600 s from creation (`sandbox-runner.ts:211`) and the step timeout excludes only downtime over 120 s, so a sandbox can expire during a long outage; then re-attach finds it gone and the step is retried (rule 4). X1 shows `POST /v1/sandboxes/{id}/renew-expiration {"expiresAt": ...}` works on 1.2.0 and 1.3.0 if a later change wants it.

### `apps/backend/src/cli.ts` and `push-broker.ts`

- In `serve` (L363-477), wire `SIGTERM` and `SIGINT` to `stop.abort()` (the E2E server already does this at `test/e2e/server.ts:436`; production does not, so today the process dies on the signal in about 0.3 s, T4 case d5).
- After `loops` end, `await pushBroker.idle(25_000)`: a new method that resolves when the per-run push locks (`locks` map, `push-broker.ts:108`) are free or after the timeout. A push in progress finishes; steps still inside `claude()` are **not** waited for (they re-attach). Then `process.exit(0)`, as the restart path does at L587 because running steps keep the process alive. The same quiesce runs before exit code 75 (definition change), which is a second restart path that today ends running steps.
- `pushBroker.recover` (`push-broker.ts:9`) already finishes a push whose process died; keep it.

### `deploy/docker-compose.yml`

`factory` service (L74-): add `stop_grace_period: 60s`. No change to `opensandbox` (a recreate of only the server is covered by X1). No drain step in the deploy command.

### Docs

- New `docs/adr/0005-an-orchestrator-restart-keeps-the-sandbox.md`: the decision, the scope (host restarts excluded), the exit-file protocol, why not snapshot-on-stop (T3 numbers), and that the rules follow ADR 0003.
- `docs/running.md:545` says today "Runs resume on the next start: an interrupted step is retried … and its sandbox is removed." Rewrite it: a running step whose sandbox survived is re-attached and continues as the same try; a step whose sandbox is gone is retried as before. Add the deploy paragraph: a deploy no longer ends a running step; `FACTORY_REATTACH=0`; the 60 s grace.
- `GLOSSARY.md`: **Orchestrator**, **Orchestrator restart** and **Re-attach** were added on 2026-12-01 (uncommitted on this branch). Use them in code comments, logs and the dashboard text. Read `docs/agents/domain.md` before writing the ADR.

## The exit-file protocol and the re-attach path

Files under `/workspace/.factory/` in the step's sandbox (all written by the sandbox user):

| File | Written by | Meaning |
|---|---|---|
| `inputs.done` | `loadInputs`, last | Inputs and setup are in place |
| `turn-N.pid` | the wrapper, first | Turn N started; contents are the wrapper shell's pid |
| `turn-N.exit` | the wrapper, last, by `mv` | Turn N ended; contents are the exit code |
| `transcript.jsonl`, `claude-stderr.txt`, `result.json` | as today | Overwritten per turn, as today |

`N` is the highest `turn-*.pid` plus one, read in a prior `sh` call by the single writer. Per-turn names mean a new turn never sees an old turn's sentinel.

`attachState()` reads the latest turn `N` (highest `turn-N.pid`):

| `turn-N.pid` | `turn-N.exit` | `kill -0 <pid>` | State | Action |
|---|---|---|---|---|
| none | none | n/a | none | Launch turn 1 (today's path) |
| yes | yes | n/a | exited | Collect now; exit code is the file's content |
| yes | no | alive | running | `waitTurn(N)` |
| yes | no | dead, seen twice 6 s apart | dead | Relaunch turn N+1 with `--continue` and the restart prompt; at most 2 per step, then `StepFailure` |

`waitTurn(N)`: every 5 s run one short `sh` (`test -f turn-N.exit && cat it; kill -0 $(cat turn-N.pid)`). A transport error means the server is down: back off (5, 10, 20, 30 s) and keep going until `remainingS()` is exhausted, then fail like today's timeout. `kill -0` is a shell builtin (no `ps`, `pgrep` or `pkill`, which are absent in `node:22-bookworm-slim`, spike A). Why two reads for `dead`: a restart in the milliseconds between the `launch` call and the pid write leaves neither file.

The restart prompt is a core template next to `wait-reply-prompt` (read `docs/layout.md` first): "The session was interrupted by an orchestrator restart. Continue from where you stopped. Verify the effect of your last tool call before relying on it." This follows spike B: a cut assistant line is dropped; a dangling `tool_use` gets a synthetic "outcome unknown" result; T2: lines are written in whole batches, so a torn line needs a kill inside one of about 10 short `write()` calls per run.

Re-attach path, start to end:

1. New process starts, `recover()` runs before `ready` (`cli.ts:459`), lists own sandboxes, calls `decideReattach`, records the re-attach in `steps.reattaches`, calls `startStep(id, {reattach:true})`.
2. `execute` loads the step and run, computes `sandboxEntry(run, step, true)`, runs the handler from the top. `ws.checkoutWorkBranch()` and `deliverable()` are idempotent reads.
3. `AgentSandbox.enter` adopts `sandbox_id`, sets `startedMs` from `runningAgeS`, records `sandbox_id` again (fenced).
4. If `inputs.done` is missing, `loadInputs` runs. Then the handler calls `claude()`, which takes the `attachState()` branch above once.
5. The handler continues as today: `doneCheck`, `COMMIT_AND_BUNDLE`, bundle fetch, fenced push (with the push-already-done guard), outcome.

## Deploy: SIGTERM, `stop_grace_period`, and the drain step

- **Signal path.** The factory image runs `tini` as PID 1 and `node` as its exec-form child (`Dockerfile:69-70` at the repository root). T4 (with Docker's init, same forwarding role; tini itself not measured): the child gets SIGTERM; with no listener it exits with code 143 in 0.24 to 0.45 s, which is today's behavior.
- **Value: `stop_grace_period: 60s`.** The handler needs: loops end (one tick, seconds), `idle` up to 25 s, DB pool close. 60 s leaves margin. T4: a longer grace costs nothing when the process exits promptly (5.2 s to exit when the handler takes 5 s), and a hung handler is killed at exactly the grace (10.0 s and 90.1 s measured), so the worst case is a 60 s delay of the new container, which starts only after the old one exits (events in T4). I did not pick 90 s: T3 shows even 90 s is too short for a snapshot (about 94 s), so a longer grace would not buy option (b); and I did not pick the 10 s default: a push in progress can take longer than that.
- **Drain step: none.** If a person wants a deploy to wait for quiet anyway, the dashboard already shows running steps; no code needed.
- **OpenSandbox server recreate** (image bump or config change): sandboxes keep running (X1). Do not recreate it while a sandbox on the host is past its `expires-at` label: the new server ends such sandboxes at start (spike C; the `rerun.sh` scripts guard against it).
- **1.3.0:** not required. If the stack moves to 1.3.0 later, T5 says the config works as is; `execd_run_as_init = false` keeps the old process tree.

## Graceful versus hard-crash matrix

"Today" is the current code. "Proposed" is after this change.

| # | Event | Today | Proposed | Evidence |
|---|---|---|---|---|
| 1 | `docker compose up -d` recreates `factory` (SIGTERM, 60 s) | Process exits in 0.3 s; running steps `interrupted`; sandboxes deleted; retry from last pushed head; all uncommitted agent work lost | Handler quiesces pushes, exits 0; new `recover()` adopts; the agent keeps running throughout; same step finishes | T1, T4, X1 |
| 2 | Orchestrator killed or OOM (SIGKILL, no handler) | Same as 1 | Same as 1, except a push in progress is finished by the existing `pushBroker.recover`, and the push-already-done guard covers a death between push and step outcome | T1, T4 |
| 3 | Definition-change restart (exit 75, `cli.ts:477`) | Same as 1 | Quiesce, exit 75, restart policy brings it back, adopt | T4 (compose side), code reading (`cli.ts:587`) |
| 4 | OpenSandbox server container restarted or recreated alone | In-flight call gets `ECONNRESET`; the step **fails**, counts toward `max_step_retries`, sandbox swept | The transport error switches `claude()` to `waitTurn`; polls with backoff until the server is back; step finishes | X1 |
| 5 | Network blip orchestrator to OpenSandbox | Same as 4 | Same as 4 | X1 (the drop in T1) |
| 6 | Docker host or daemon restart; sandbox container gone | Interrupted, retry from last pushed head | Same (fallback): step interrupted with `its sandbox was gone`, retry. No work saved. | Not tested (open items) |
| 7 | Agent process dies inside a live sandbox (OOM, execd timeout kill) | `claude()` sees the exit or no result file, `StepFailure`, counted | Same when the exit sentinel exists. If the wrapper died too (no sentinel, pid dead twice): relaunch with `--continue`, at most 2 times, then `StepFailure` | Design; `dead` detection untested |
| 8 | Orchestrator down longer than the step timeout | `recover()` interrupts, retry | `recover()` adopts; the first tick's timeout check (`runningAgeS`, wall time minus stored downtime) fails the step as for any overlong step | Code reading |
| 9 | Re-attach itself fails (`attachState` error, repeated restarts) | n/a | After 3 re-attaches or any unexpected error, interrupt the step and fall back to retry; the sandbox is then swept | Design |
| 10 | Wait steps (`AWAIT_APPROVAL`, `AWAIT_ANSWER`) | Snapshot-based ([ADR 0002](../../docs/adr/0002-waits-snapshot-the-sandbox.md)) | Unchanged | n/a |

Graceful versus crash differ only in rows 1 and 2: the handler only protects an in-progress push, and `pushBroker.recover` covers the crash case. The agent's survival does not depend on the handler.

## Failure modes and rollback

| Failure mode | Effect | Mitigation |
|---|---|---|
| Adopting a sandbox that is not this step's | A wrong agent's result is collected | Adopt only when `sandboxIsLive(sb)` and the factory and environment metadata match (`ownSandboxes()`); `step.sandbox_id === sb.id` |
| Two orchestrators attached to one step | Two writers | Compose starts the new container only after the old exited (T4 events). A manual second instance on the same database is a deploy error; `claimStep` does not guard adopt (status is already `running`) |
| Stale sentinel read as the new turn's | Collects the wrong result | Per-turn file names; `result.json` removed after the pid file is written |
| Restart in the milliseconds between launch and pid write | State reads `none` or the previous turn's `exited` | Two reads 6 s apart for `dead`; at worst a counted `StepFailure` "no result file" and a retry |
| Torn last session line, or lost unwritten lines | The agent loses the last tool result or message | T2, B: `--continue` tolerates it; the restart prompt tells Claude to verify the last tool call |
| Sandbox keeps a CPU and disk lease during the outage | Same as a normal step | Bounded by the step timeout plus 600 s TTL |
| `recover()` listing fails at boot | Adoption cannot decide | 60 s retry, then the old behavior (interrupt all) |
| A crash loop re-attaches the same step forever | Resource use | `decideReattach` rule 6: the fourth time, the step is interrupted and retried |
| An Owner action races a re-attach | The Owner's intent ignored | `decideReattach` rule 2 at `recover()`; after that, the action's own sandbox stop and the fenced writes (`Superseded`) |
| Goal rounds restart from round 1 | Extra rounds, less exact `rounds` evidence | Time and `max_goal_rounds` still bound it; journal as a follow-up |

**Rollback.** The only schema change is the additive `steps.reattaches` column, which the previous image ignores, so rollback is a redeploy of the previous image: its `recover()` interrupts running steps and deletes their sandboxes (today's behavior). The files written in sandboxes are harmless. A running deployment can turn the feature off with `FACTORY_REATTACH=0` and a restart (one restart that interrupts as today). The `stop_grace_period` change is independently revertible.

## Test plan

Unit, pure, no database (ADR 0003): `decideReattach` gets one test per rule in the table above, including each Owner action (Stop, Cancel, Rewind, Rerun) expressed as its effect on the run and step, and `reattaches` at 2 and 3.

Unit, `apps/backend/test/engine-db.test.ts` style (`dbTest`, `DbTestWorld`, fake sandboxes in `test/fakes.ts`):

1. **recover adopts** (adapts the test at L815-851): a running step whose `sandbox_id` is in `w.sandboxes` with matching metadata stays `running`, is not deleted, and `w.executed` shows one re-attached start; its sibling leftover sandboxes (`sb-sibling`, `sb-other`, `sb-none`) are still deleted or left as today.
2. **recover interrupts** when the sandbox is missing (error `... its sandbox was gone`), foreign, or the step has no `sandbox_id` or `provider === "agy"`; the next tick retries uncounted, as in the existing test.
3. **recover when listing fails** (adapts L855): retries, then interrupts; does not throw.
4. **kill switch** `FACTORY_REATTACH=0` reproduces today's test exactly.
5. **sweep** does not reap an adopted sandbox; does reap it once the step ends.
6. **timeout** across a restart uses `runningAgeS`: a short restart counts, downtime over 120 s does not.
7. **history**: a re-attach appends one entry to `steps.reattaches`; the fenced append fails for a step that is no longer `running`, and then no start happens.

Unit, `agent-sandbox.test.ts` and `claude-runner.test.ts` (scripted fake `sh`):

7. `attachState` for each row of the protocol table; `exited` does not relaunch and does not delete `result.json`.
8. `waitTurn` polls until the sentinel; survives transport errors with backoff; stops at the timeout.
9. `launch` that throws a transport error falls into `waitTurn`; a non-zero exit code does not.
10. `dead` twice relaunches with `--continue` and the restart prompt; a third time fails.
11. `claude.command()` golden: wrapper text, `exit $rc` preserves the code, `rm result.json` only on resume turns.
12. `needsInputs` with and without `inputs.done`.
13. `runImplement` push-already-done guard (HEAD equals `run.head_sha`: outcome `bundled`, not `no_changes`).

Unit, `cli.test.ts`: `serve` with an aborted signal stops the loops, waits for `pushBroker.idle`, returns; `idle` times out.

E2E (`apps/backend/test/e2e/server.ts` already stops on SIGTERM, L436): extend the fake sandbox (`LocalSandboxes`, `test/fakes.ts:448`) so a command runs detached with its files on disk. Scenario: start the server, a step reaches `claude()`, SIGTERM the server, start a new one on the same database; the step finishes as the same try (no second step row, one launch). A second scenario kills with SIGKILL.

Infrastructure regression (already scripted, rerunnable): `/tmp/spike-1/rerun.sh` (T1), `/tmp/spike-x1/rerun.sh` (X1), `/tmp/spike-5/rerun.sh` (T5). Move them under `scripts/` or `apps/backend/test/` only if wanted.

Staging acceptance (needs the real token or gateway; not done): on `factory-staging`, start a real run, `docker compose up -d --force-recreate factory` while the implementer runs. Expect log line `re-attached to sandbox`, the same step id succeeds, no new step row, the transcript has one continuous session.

## Open items

Not verified; each could change the design:

1. **A real `claude -p` in an OpenSandbox sandbox under a client drop.** T1 used a stand-in (same redirects, held outbound socket). Needs a token or gateway. First thing to run on staging.
2. **`dead` detection** (pid file, `kill -0`, relaunch) and what execd does to a command at its own `timeout` after the client left. Designed, not run.
3. **Host or Docker daemon restart:** whether sandbox containers survive it or come back, and whether snapshots survive (open item 3 of the report). Row 6 assumes the sandbox is lost.
4. **Random `create` and `restore` failures from host-port collisions** (HTTP 500 "Egress sidecar container failed to start"; server log: `Bind for 172.17.0.1:<port> failed: port is already allocated`; T5). The live and staging servers use the same `port_range` (40000 to 41000). Matters for waits and for any new sandbox, not specifically for this change; existing retries cover it. Cheap hardening, separate change: a different range for staging and a client retry on `DOCKER::SANDBOX_START_FAILED`.
5. **Goal-round replay.** A journal of completed turns (`turn-N` results) would restore exact round numbering. Skipped for size.
6. **`claude --bg`** was not pursued (not a drop-in; spike B).
7. **Option (c)** for host loss is not designed here.
8. **The Claude gateway.** The agent talks to the model from the sandbox. If `FACTORY_CLAUDE_GATEWAY_URL` points at a service that the same deploy recreates, the in-flight model request fails. Whether Claude Code retries and finishes the turn was not tested. With no gateway (the subscription token path) the sandbox does not depend on any container the deploy recreates.
9. **Not read:** the pages listed at the end of the report.

Decisions: settled on 2026-12-01; see **Decisions** at the top.

## Review log

**Second-model review: not done.** The contract asks for one adversarial review by a different model family (Codex `gpt-6-luna`, xhigh). The review thread started and failed at once with `You've hit your usage limit ... try again at Dec 3rd, 2026 12:03 PM` (provider `codex`). It read no file and produced no finding. Until a second-family review runs, this proposal has **no** independent review. On 2026-11-30 the review was waived: no Codex quota, and sending the repo to another provider was not approved. Run a second-family review before anyone implements this proposal.

**Self-review by the author (Claude Sonnet 5.5), which does not replace it.** Three gaps found by rereading the proposal against `engine.ts`, `steps.ts` and `sandbox-runner.ts`; each is fixed above:

| # | Finding | Change |
|---|---|---|
| 1 | `recover()` was to increment `reattach.count` in the sandbox, but `Sandboxes` (`ctx.ts:21`) has no `run` | Moved the counter and the loop guard into `AgentSandbox.enter()`; on 2026-12-01 moved again into `steps.reattaches` and `decideReattach`, which also serves the history line |
| 2 | Making `restored` false on every re-attach would break a step that was resumed from a wait and restarts before its first launch (it would use the stage prompt and no `--continue`) | `restored` on a re-attach is derived from the run (`wait_snapshot_id` and a reply for this stage) |
| 3 | The agent's model traffic may depend on a container the deploy recreates (the Claude gateway) | Added as open item 8 |
