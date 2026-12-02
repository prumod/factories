---
status: accepted
---

# An Orchestrator restart keeps the sandbox

An Orchestrator restart (a deploy, a crash, an OOM kill, the exit after a definition change) used to interrupt every running step, delete its sandbox and retry the Stage from the last pushed head. The agent in that sandbox was still working; its uncommitted work and its time were lost, several times a day. We keep the sandbox instead: at startup the new Orchestrator re-attaches each running step to its sandbox, and the step finishes as the same step and try.

**Scope.** An Orchestrator restart, and an OpenSandbox server restart or a dropped call. Not a Docker host or daemon restart: the sandbox is gone, and the step is interrupted and retried as before.

**Exit-file protocol.** Each agent turn is one foreground shell in the sandbox, run in its own session (`setsid -w`). The shell writes a pid file first and an exit-code file last, each under the step's id and the turn's number, and each written to a temporary name and renamed, so it appears whole or not at all. The pid is the session's shell, which leads the process group that holds the agent: a dead turn's group can be stopped as a whole. Where `setsid -w` cannot run (busybox's, or none), the turn's shell has no session of its own: its pid leads no group, and a stop kills that pid alone. A re-attached step's first agent call reads the latest turn's files instead of launching: an exit code is collected, a pid without an exit code is waited for, no files launch the turn as before. The turn's number comes from the files, so a new turn never reads an older turn's exit code.

**Edge cases of a re-attach.**

- *Dead agent.* A turn whose pid file names a dead process and that has no exit-code file is read again 6 s later; dead on both reads, the agent is relaunched in the same sandbox with its session continued (`--continue`) and the `restart-prompt` template, a core template next to the wait-reply prompt. It tells the agent that an Orchestrator restart interrupted its session, to continue where it stopped, and to verify the effect of its last tool call. Each relaunch first writes a `relaunch-N` file next to the turn files, so the count is read from the sandbox, and an Orchestrator that re-attaches later does not start it again from zero. Before a relaunch, the dead turn's process group is killed (the pid alone where no group holds it) and waited for until none of its live members is left, so the agent it started never runs beside the relaunched one. A zombie is not live: the sandbox's PID 1 does not reap the orphans it adopts. A pid file that holds no process id above 1 is refused, and the step fails. A relaunch's call is its outcome only when it returns a shell's own exit code, 0 to 126 (`isWrapperExit`). OpenSandbox's -1 and 127, a signal's code, and a dropped call say nothing of the agent: its turn is settled from its files, and only an `exited` turn is final. The read of those files goes through the retried poll and gets at least 10 s (`POST_RELAUNCH_GRACE_S`), even when the step's time is spent, so a relaunch that completes late is not lost to the clock. A third death fails the step. The relaunch truncates the sandbox's transcript, so the dead turn's output is kept on the step first: appended on its own lines, and recorded as the step's transcript and models at once, so a step that then fails still shows it.
- *Push already done.* The first Orchestrator may have pushed the step's commit and died before it recorded the step. On a re-attached Implement step, before commit-and-bundle, a sandbox that holds the bundle, a clean tree and a HEAD equal to a fresh read of the run's head is recorded as bundled at that head: the branch has moved past the step's start, so commit-and-bundle would report "no changes". Without the bundle, a HEAD that equals the run's head is where the step started, and "no changes" stays true. On a goal-rounds step, the recorded head still runs the step's verification command once, with no agent turn; a failing check fails the step (`check_failed`).
- *Setup.* Loading the inputs ends by writing `/workspace/.factory/inputs.done`. A re-attached step loads them again only when that marker is missing (an Orchestrator restart during setup) and no agent turn has begun (`agentBegan`): an agent that began may still read its inputs, so they are not overwritten beside it. A sandbox restored from a wait's snapshot never loads them.
- *Resumed from a wait.* Whether a re-attached sandbox is "restored" is derived from the run (a wait snapshot and a reply for the step's Stage), so the step keeps the wait-reply prompt and `--continue`.
- *Goal rounds.* They begin again from round 1 after a re-attach, and the round limit is counted by each Orchestrator: the collected session counts as its round 1, so a re-attached step can run sessions up to the limit on top of those the earlier Orchestrator ran (with a limit of 3, a step re-attached in round 2 ran 4 sessions). The remaining time still bounds them, and the first agent call collects the latest turn.
- *Verify.* A Verify step runs its test command and done check before its agent. They keep their exit codes in files next to their output. A re-attached Verify step whose agent already began (running, dead or exited) reads their exit codes from those files instead, so the checks neither race the agent nor overwrite its evidence. A code that is missing is not run beside a running agent: the missing check runs after the agent's turn ends, so the verdict still holds every check (it fails closed). If the agent has not begun, the checks run before it.

**Rules.** Whether a step is re-attached is one pure decision (`apps/backend/src/reattach.ts`, after ADR 0003), tested through recovery. First match wins: re-attach off (`FACTORY_REATTACH=0`); the run moved on or a Revert is pending, so Stop, Cancel, Rewind and Rerun win; not a Claude agent, or GRADE or OPEN_PR; its Stage gone from the loaded definition, or now on another provider than Claude; the sandboxes could not be listed; no sandbox, or it is missing; the sandbox is not the step's own; 3 re-attaches already. Otherwise re-attach. Each re-attach is a timestamp in `steps.reattaches`, recorded only while the step runs and holds that sandbox, at the same Stage and `state_seq` with no Revert pending, and with the re-attach count the decision saw. A step whose re-attach is not recorded is not started, and its sandbox is left to the sweep. The re-attached agent's time is the step timeout less wall time since the Stage was entered, less stored downtime.

**Shutdown.** SIGTERM and SIGINT abort the serve loops. The process then waits, up to 25 s, until no push holds a lock and no step that pushed is still recording its end, closes the database pool and exits; it does not wait for running agents. A step is awaiting its end from its push (inside the push's lock) until its end is recorded, so the wait covers the step's end write too. The definition-change exit takes the same path before it exits with its restart code. The compose service gets a stop grace period of 60 s, so a push in progress can finish; there is no drain step. A second signal, of either kind, exits at once. Its known limits are listed below.

**Rollout.** Re-attach is off by default: the compose file sets `FACTORY_REATTACH` to `0` unless the deployment sets it. Staging turns it on (`deploy/staging.env`). Ticket #283 flips the production default to on after the staging acceptance run passes. The code treats only `0` as off.

## Considered options

- **Snapshot the sandbox at shutdown and continue the session from it.** Rejected: a snapshot of an implementer sandbox took 92–96 s with the sandbox paused 88–94 s, longer than a deploy should wait, and a crash or SIGKILL takes no snapshot at all.
- **Drain: let a deploy wait for running steps.** Rejected: steps run for up to 40 minutes, and a crash cannot drain.
- **A durability tool (Temporal, Inngest, Restate and others).** Rejected: none can resume inside one long agent call.

## Consequences

- The agent's survival does not depend on a shutdown handler: SIGKILL and SIGTERM give the same result.
- A step that crashes the Orchestrator is re-attached at most 3 times, then retried.
- A long outage can expire the sandbox (its lifetime is wall time); the step is then retried.

## Known limits

- A push between `git push` and the run's head update is not recognized: the re-attached step reports "no changes", though its commit is on the branch.
- An Orchestrator restart while the Verify test command is running re-runs it.
- A zombie wrapper reads as alive: `turnStateCommand` still uses `kill -0`, so the step waits for it until its time runs out. A zombie orphan does not block a relaunch.
- A pid the system has reused reads as alive. Where no process group holds the pid (a turn without `setsid -w`), the stop kills that pid, which may then be a reused one.
- A completed relaunch's read may run up to 10 s past the step's time, so the step can end that much late.
- A step can take a push lock after the shutdown wait ends. That push can be cut short when the process exits.
- A step that ends without a push can still fail to record its end once the database pool closes first: serve does not wait for it.
- A SIGTERM during startup recovery is not aborted. Recovery takes up to 60 s per factory, which the 60 s grace period bounds.
- The sandbox is released before the push. `AgentSandbox.use` releases the sandbox when its work returns, and the push comes after that (steps.ts, `doImplement`). So push-already-done applies only when the sandbox survived. A crash after the push finds no sandbox, so the step is interrupted and retried (the "no sandbox, or it is missing" rule above).

Not decided here: periodic checkpoints that would survive a Docker host restart.
