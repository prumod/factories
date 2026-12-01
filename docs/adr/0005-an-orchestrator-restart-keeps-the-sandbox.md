---
status: accepted
---

# An Orchestrator restart keeps the sandbox

An Orchestrator restart (a deploy, a crash, an OOM kill, the exit after a definition change) used to interrupt every running step, delete its sandbox and retry the Stage from the last pushed head. The agent in that sandbox was still working; its uncommitted work and its time were lost, several times a day. We keep the sandbox instead: at startup the new Orchestrator re-attaches each running step to its sandbox, and the step finishes as the same step and try.

**Scope.** An Orchestrator restart, and an OpenSandbox server restart or a dropped call. Not a Docker host or daemon restart: the sandbox is gone, and the step is interrupted and retried as before.

**Exit-file protocol.** Each agent turn is one foreground shell in the sandbox. It writes a pid file first and an exit-code file last, each under the step's id and the turn's number, and each written to a temporary name and renamed, so it appears whole or not at all. A re-attached step's first agent call reads the latest turn's files instead of launching: an exit code is collected, a pid without an exit code is waited for, no files launch the turn as before. The turn's number comes from the files, so a new turn never reads an older turn's exit code.

**Edge cases of a re-attach.**

- *Dead agent.* A turn whose pid file names a dead process and that has no exit-code file is read again 6 s later; dead on both reads, the agent is relaunched in the same sandbox with its session continued (`--continue`) and the `restart-prompt` template, a core template next to the wait-reply prompt. It tells the agent that an Orchestrator restart interrupted its session, to continue where it stopped, and to verify the effect of its last tool call. Each relaunch first writes a `restart-N` file next to the turn files, so the count is read from the sandbox, and an Orchestrator that re-attaches later does not start it again from zero. A third death fails the step. The relaunch truncates the sandbox's transcript, so the dead turn's output is appended to the step's transcript first.
- *Push already done.* The first Orchestrator may have pushed the step's commit and died before it recorded the step. On a re-attached Implement step, before commit-and-bundle, a sandbox that holds the bundle, a clean tree and a HEAD equal to a fresh read of the run's head is recorded as bundled at that head: the branch has moved past the step's start, so commit-and-bundle would report "no changes". Without the bundle, a HEAD that equals the run's head is where the step started, and "no changes" stays true.
- *Setup.* Loading the inputs ends by writing `/workspace/.factory/inputs.done`. A re-attached step loads them again only when that marker is missing (a restart during setup); a sandbox restored from a wait's snapshot never loads them.
- *Resumed from a wait.* Whether a re-attached sandbox is "restored" is derived from the run (a wait snapshot and a reply for the step's Stage), so the step keeps the wait-reply prompt and `--continue`.
- *Goal rounds.* They restart from round 1 after a re-attach, bounded by the round limit and the remaining time; the first agent call collects the latest turn. The numbering across a re-attach is not exact.
- *Verify.* A Verify step runs its test command and done check before its agent. They keep their exit codes in files next to their output. A re-attached Verify step whose agent already began (running, dead or exited) skips them and reads the exit codes from those files, so they neither race the agent nor overwrite its evidence; if the agent has not begun, they run.

**Rules.** Whether a step is re-attached is one pure decision (`apps/backend/src/reattach.ts`, after ADR 0003), tested through recovery. First match wins: re-attach off (`FACTORY_REATTACH=0`); the run moved on or a Revert is pending, so Stop, Cancel, Rewind and Rerun win; not a Claude agent, or GRADE or OPEN_PR; its Stage gone from the loaded definition, or now on another provider than Claude; the sandboxes could not be listed; no sandbox, or it is missing; the sandbox is not the step's own; 3 re-attaches already. Otherwise re-attach. Each re-attach is a timestamp in `steps.reattaches`, recorded only while the step runs and holds that sandbox, at the same Stage and `state_seq` with no Revert pending, and with the re-attach count the decision saw. A step whose re-attach is not recorded is not started, and its sandbox is left to the sweep. The re-attached agent's time is the step timeout less wall time since the Stage was entered, less stored downtime.

## Considered options

- **Snapshot the sandbox at shutdown and continue the session from it.** Rejected: a snapshot of an implementer sandbox took 92–96 s with the sandbox paused 88–94 s, longer than a deploy should wait, and a crash or SIGKILL takes no snapshot at all.
- **Drain: let a deploy wait for running steps.** Rejected: steps run for up to 40 minutes, and a crash cannot drain.
- **A durability tool (Temporal, Inngest, Restate and others).** Rejected: none can resume inside one long agent call.

## Consequences

- The agent's survival does not depend on a shutdown handler: SIGKILL and SIGTERM give the same result.
- A step that crashes the Orchestrator is re-attached at most 3 times, then retried.
- A long outage can expire the sandbox (its lifetime is wall time); the step is then retried.

Not decided here: periodic checkpoints that would survive a Docker host restart.
