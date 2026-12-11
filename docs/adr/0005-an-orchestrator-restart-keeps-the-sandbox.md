---
status: accepted
---

# An Orchestrator restart keeps the sandbox

An Orchestrator restart (a deploy, a crash, an OOM kill, the exit after a definition change) used to interrupt every running step, delete its sandbox and retry the Stage from the last pushed head. The agent in that sandbox was still working; its uncommitted work and its time were lost, several times a day. We keep the sandbox instead: at startup the new Orchestrator re-attaches each running step to its sandbox, and the step finishes as the same step and try.

**Scope.** An Orchestrator restart, and an OpenSandbox server restart or a dropped call. Not a Docker host or daemon restart: the sandbox is gone, and the step is interrupted and retried as before.

**Agent commands.** Each agent turn is an OpenSandbox background command (execd's `POST /command` with `background: true`), which `exec`s Claude, so the command's status is Claude's own. execd keeps that status (`GET /command/status/{id}`: running, then the exit code, or -1 and the signal for a command a signal ended) for at least 24 h, whoever started the command: the Orchestrator waits for the agent by reading it every 5 s, within the step's time. The step records its commands in `steps.agent_commands`, each with its turn, its relaunch number and its id: the entry before the start, and the id once the server returns it, both fenced as a re-attach is (the step's state, the run with no Revert pending, and the re-attach count the step was read with, so an Orchestrator that read the step before a re-attach cannot overwrite the commands or start a second agent). A re-attached step's first agent call collects its latest command instead of starting one; its next turn is a new command. A command's own timeout is the step's remaining time plus the final read's grace (10 s): a backstop that ends a leaked process, never before the wait's own bound, so a command killed by its timeout is not read as a dead agent while the step has time.

**Edge cases of a re-attach.**

- *Unknown command.* A command whose id the sandbox's server does not know (HTTP 404) while the sandbox is there fails the step, and the step is retried in a clean sandbox: an execd that forgot its commands may have left the agent running, and no one can read or stop it, so it is the same ambiguity as an agent command recorded with no id. The sandbox is deleted with the failed step, and the agent with it. It is never relaunched in the same sandbox.
- *Dead agent.* A command that a signal ended (exit code -1) is a dead agent. In a re-attached step it is relaunched in the same sandbox with its session continued (`--continue`) and the `restart-prompt` template, a core template next to the wait-reply prompt. It tells the agent that an Orchestrator restart interrupted its session, to continue where it stopped, and to verify the effect of its last tool call. A relaunch is a new command with the dead one's turn and the next relaunch number, so the count comes from the step's recorded commands, and an Orchestrator that re-attaches later does not start it again from zero. A third death fails the step. A step no Orchestrator restart re-attached does not relaunch: its dead agent fails it, as before. The last read of a status gets at least 10 s (`FINAL_READ_GRACE_S`), even when the step's time is spent, so an agent that ended late is not lost to the clock. The dead agent's output is kept on the step before the relaunch: appended on its own lines, and recorded as the step's transcript and models at once, so a step that then fails still shows it; the sandbox's copy is then removed, so it is kept once.
- *Push already done.* The first Orchestrator may have pushed the step's commit and died before it recorded the step. On a re-attached Implement step, before commit-and-bundle, a sandbox that holds the bundle, a clean tree and a HEAD equal to a fresh read of the run's head is recorded as bundled at that head: the branch has moved past the step's start, so commit-and-bundle would report "no changes". Without the bundle, a HEAD that equals the run's head is where the step started, and "no changes" stays true. On a goal-rounds step, the recorded head still runs the step's verification command once, with no agent turn; a failing check fails the step (`check_failed`).
- *Setup.* Loading the inputs ends by writing `/workspace/.factory/inputs.done`. A re-attached step loads them again only when that marker is missing (an Orchestrator restart during setup) and no agent turn has begun (`agentBegan`): an agent that began may still read its inputs, so they are not overwritten beside it. A sandbox restored from a wait's snapshot never loads them.
- *Resumed from a wait.* Whether a re-attached sandbox is "restored" is derived from the run (a wait snapshot and a reply for the step's Stage), so the step keeps the wait-reply prompt and `--continue`.
- *Goal rounds.* They begin again from round 1 after a re-attach, and the round limit is counted by each Orchestrator: the collected session counts as its round 1, so a re-attached step can run sessions up to the limit on top of those the earlier Orchestrator ran (with a limit of 3, a step re-attached in round 2 ran 4 sessions). The remaining time still bounds them, and the first agent call collects the latest turn.
- *Verify.* A Verify step runs its test command and done check before its agent. They keep their exit codes in files next to their output. A re-attached Verify step whose agent already began (running, dead or exited) reads their exit codes from those files instead, so the checks neither race the agent nor overwrite its evidence. A code that is missing is not run beside a running agent: the missing check runs after the agent's turn ends, so the verdict still holds every check (it fails closed). If the agent has not begun, the checks run before it.

**Rules.** Whether a step is re-attached is one pure decision (`apps/backend/src/reattach.ts`, after ADR 0003), tested through recovery. First match wins: re-attach off (`FACTORY_REATTACH=0`); the run moved on or a Revert is pending, so Stop, Cancel, Rewind and Rerun win; not a Claude agent, or GRADE or OPEN_PR; its Stage gone from the loaded definition, or now on another provider than Claude; the sandboxes could not be listed; no sandbox, or it is missing; the sandbox is not the step's own; an agent command recorded with no id (the Orchestrator died between the start and the id's record, so an agent may run that no one can read or stop: the sweep deletes the sandbox, and the agent with it); 3 re-attaches already. Otherwise re-attach. Each re-attach is a timestamp in `steps.reattaches`, recorded only while the step runs and holds that sandbox, at the same Stage and `state_seq` with no Revert pending, and with the re-attach count the decision saw. A step whose re-attach is not recorded is not started, and its sandbox is left to the sweep. The re-attached agent's time is the step timeout less wall time since the Stage was entered, less stored downtime.

**Shutdown.** SIGTERM and SIGINT abort the serve loops. The process then waits, up to 25 s, until no push holds a lock and no step that pushed is still recording its end, closes the database pool and exits; it does not wait for running agents. A step is awaiting its end from its push (inside the push's lock) until its end is recorded, so the wait covers the step's end write too. The definition-change exit takes the same path before it exits with its restart code. The compose service gets a stop grace period of 60 s, so a push in progress can finish; there is no drain step. A second signal, of either kind, exits at once. Its known limits are listed below.

**Between inline Stages in Open Factory Spec 0.1.** Each new Step gets a fresh sandbox. An inline Step restores the Scope Worker's latest session snapshot and loads the current Stage's inputs. If the snapshot is missing or cannot be restored, the Worker reads the stored Transcripts of its completed inline Steps in a new Harness session. A committed Move drops superseded snapshot references and queues them for deletion. A terminal Move releases all snapshots for the run. The Transcripts remain in the run history.

**Rollout.** Re-attach is on by default. It ran on staging first, and a real Claude run survived an Orchestrator restart there (ticket #283). `FACTORY_REATTACH=0` turns it off. The code treats only `0` as off.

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
- A command whose id the sandbox's server does not know fails the step, though its agent may have ended: the step is retried in a clean sandbox, and the work in the old one is lost. Not verified against a real execd restart.
- An Orchestrator that overlaps its successor (a deploy that starts the new one before the old one stops) and whose record of an agent command is refused ends its step as superseded, which releases the sandbox: the successor's agent goes with it, and the step is retried. Seen in the stale-Orchestrator test; the fence keeps the commands intact, not the sandbox.
- Deploying this version while a step started by the previous version (agent turns that wrote turn files, with no recorded command) still runs makes the new Orchestrator launch a second agent beside it. On a deployment with `FACTORY_REATTACH=1`, wait for running steps to end (or accept an interrupt) before this upgrade.
- A start whose call drops before the id arrives fails the step, even when the agent started: no one can read or stop it, so the step is not waited on. The sandbox goes with the step, and the agent with it.
- An agent that Claude's own crash ends with an exit code (not a signal) is not relaunched: its exit code fails the step, as before.
- An agent's last status read may run up to 10 s past the step's time, so the step can end that much late.
- Not verified with a real `claude` process.
- A step can take a push lock after the shutdown wait ends. That push can be cut short when the process exits.
- A step that ends without a push can still fail to record its end once the database pool closes first: serve does not wait for it.
- A SIGTERM during startup recovery is not aborted. Recovery takes up to 60 s per factory, which the 60 s grace period bounds.
- The sandbox is released before the push. `AgentSandbox.use` releases the sandbox when its work returns, and the push comes after that (steps.ts, `doImplement`). So push-already-done applies only when the sandbox survived. A crash after the push finds no sandbox, so the step is interrupted and retried (the "no sandbox, or it is missing" rule above).

Not decided here: periodic checkpoints that would survive a Docker host restart.
