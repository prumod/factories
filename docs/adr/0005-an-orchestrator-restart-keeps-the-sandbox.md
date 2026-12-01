---
status: accepted
---

# An Orchestrator restart keeps the sandbox

An Orchestrator restart (a deploy, a crash, an OOM kill, the exit after a definition change) used to interrupt every running step, delete its sandbox and retry the Stage from the last pushed head. The agent in that sandbox was still working; its uncommitted work and its time were lost, several times a day. We keep the sandbox instead: at startup the new Orchestrator re-attaches each running step to its sandbox, and the step finishes as the same step and try.

**Scope.** An Orchestrator restart, and an OpenSandbox server restart or a dropped call. Not a Docker host or daemon restart: the sandbox is gone, and the step is interrupted and retried as before.

**Exit-file protocol.** Each agent turn is one foreground shell in the sandbox. It writes a pid file first and an exit-code file last, each under the step's id and the turn's number, and each written to a temporary name and renamed, so it appears whole or not at all. A re-attached step's first agent call reads the latest turn's files instead of launching: an exit code is collected, a pid without an exit code is waited for, no files launch the turn as before. The turn's number comes from the files, so a new turn never reads an older turn's exit code.

**Rules.** Whether a step is re-attached is one pure decision (`apps/backend/src/reattach.ts`, after ADR 0003), tested through recovery. First match wins: re-attach off (`FACTORY_REATTACH=0`); the run moved on or a Revert is pending, so Stop, Cancel, Rewind and Rerun win; not a Claude agent, or GRADE or OPEN_PR; its Stage gone from the loaded definition, or now on another provider than Claude; the sandboxes could not be listed; no sandbox, or it is missing; the sandbox is not the step's own; 3 re-attaches already. Otherwise re-attach. Each re-attach is a timestamp in `steps.reattaches`, recorded only while the step runs and holds that sandbox, at the same Stage and `state_seq` with no Revert pending, and with the re-attach count the decision saw. A step whose re-attach is not recorded is not started, and its sandbox is left to the sweep. The re-attached agent's time is the step timeout less wall time since the Stage was entered, less stored downtime.

**Shutdown.** SIGTERM and SIGINT abort the serve loops. The process then waits until no push holds a lock at the same moment (up to 25 s), closes the database pool and exits; it does not wait for running agents. The definition-change exit takes the same path before it exits with its restart code. The compose service gets a stop grace period of 60 s, so a push in progress can finish; there is no drain step. A second signal, of either kind, exits at once. Known limits:
- A step can take a push lock after the wait ends. That push can be cut short when the process exits.
- A step that finishes after its push may fail to record its end once the database pool closes. The next Orchestrator then retries it as a new try.
- A SIGTERM during startup recovery is not aborted. Recovery takes up to 60 s per factory, which the 60 s grace period bounds.

## Considered options

- **Snapshot the sandbox at shutdown and continue the session from it.** Rejected: a snapshot of an implementer sandbox took 92–96 s with the sandbox paused 88–94 s, longer than a deploy should wait, and a crash or SIGKILL takes no snapshot at all.
- **Drain: let a deploy wait for running steps.** Rejected: steps run for up to 40 minutes, and a crash cannot drain.
- **A durability tool (Temporal, Inngest, Restate and others).** Rejected: none can resume inside one long agent call.

## Consequences

- The agent's survival does not depend on a shutdown handler: SIGKILL and SIGTERM give the same result.
- A step that crashes the Orchestrator is re-attached at most 3 times, then retried.
- A long outage can expire the sandbox (its lifetime is wall time); the step is then retried.

Not decided here: periodic checkpoints that would survive a Docker host restart.
