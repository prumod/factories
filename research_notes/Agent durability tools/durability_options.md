# Durable long-running coding agents: tools and options for the factory

Research date: 2026-11-30

**Scope.** When the orchestrator restarts in the middle of a step, `recover()` marks the running step `interrupted` and deletes every leftover sandbox ([`engine.ts:247-260`](../../apps/backend/src/engine.ts)). `retry` then starts a new step in a fresh sandbox with the full stage prompt ([`engine.ts:912-917`](../../apps/backend/src/engine.ts), [`steps.ts:126-142`](../../apps/backend/src/steps.ts)). One implementer step lost 4 minutes of agent work this way. This note asks which third-party tools make a coding agent survive a restart, and which of them could fit a Node 22 orchestrator with a Postgres step engine that runs Claude Code in an OpenSandbox sandbox. It also assesses three options that add no dependency.

**Method.** Primary sources only: vendor docs, repository files, license files, specs and the GitHub API, read on 2026-11-30. OpenSandbox source and Pi Durable files were downloaded as text and read, never executed. Vendor docs pages were read through a fetch tool that returns a summary of the page; quotes from those pages are as the tool returned them. The pages behind spike D's items 8 to 11 were later re-read as saved text; the rest still carry this caveat. Search queries used only generic terms.

**Tags.**
- **(source)**: read in the tool's own code or spec.
- **(docs)**: read in the vendor's official docs.
- **(secondary, unverified)**: a blog, a search snippet or a community repo. Not confirmed at the source.
- **(unverified)**: no source read, or the claim needs a test.

---

## Short answer

**Do not add a durable-execution framework. The missing piece is not a durable executor. It is keeping the sandbox, the Claude session and the running command identity, and re-attaching to them after a restart.** Every workflow engine below (Temporal, Inngest, Restate, DBOS, Trigger.dev, Vercel Workflow, LangGraph, Pi Durable) saves the results of finished steps and replays the rest. The 4 lost minutes sit inside one step: a single `sb.claude(...)` call in `runImplement` ([`steps.ts:353`](../../apps/backend/src/steps.ts)). An engine would re-run that step from its start after a crash, which is what `retry` does today. The Claude Code session file, the work tree and the agent process all live in the sandbox, and the factory deletes the sandbox on recovery.

Ranking for this system:

1. **(a) Keep the sandbox alive and re-attach (no new dependency).** It is the only option that can keep the in-flight work after a **hard** orchestrator crash, with no snapshot taken in time. By reading OpenSandbox's source, a foreground command is not cancelled when its HTTP client disconnects, so Claude Code probably keeps running while the orchestrator is down. **Spike A confirmed this by experiment** on `release-1.2.0` with shell loops (see "Spike results"); a real `claude -p` run inside a sandbox is still untested. The code already has the hook for it: `sandboxEntry` returns `{ adopt: step.sandbox_id }` ([`steps.ts:137-138`](../../apps/backend/src/steps.ts)). Touches: `recover()` (stop deleting), `retry`/`createStep` (carry `sandbox_id`), `sweepSandboxes` (do not reap an adopted sandbox), and `AgentSandbox.claude` (attach to the running command, read `result.json`, or continue the session).
2. **(b) Snapshot the sandbox at interruption and continue the session (extends ADR 0002).** The snapshot and `claude --continue` path is already verified for waits. A SIGTERM handler is missing today: `apps/backend/src` has no `SIGTERM`, `SIGINT` or `process.on` call (grep, 2026-11-30), so a graceful restart gets no chance to snapshot. **Spike C: a handler would have only Docker's 10 s default grace period, and a snapshot of a real checkout can take far longer (24 s for 500 MB in spike A; `opensandbox.toml` says real ones exceeded 180 s under load).** So (b) needs a longer `stop_grace_period` or a drain step before the restart. This option covers graceful restarts only when that time exists. After a hard crash it works only if `recover()` snapshots the surviving container before deleting it. It does not keep process memory, so the model turn in flight is lost, but every completed tool call in the Claude session file is kept.
3. **(c) Periodic work-in-progress checkpoints (no new dependency).** Copy the Claude session file and a WIP bundle out of the sandbox every few minutes. It is the only option here that also survives loss of the sandbox itself (Docker host restart, sandbox expiry). It costs the most code. Build it only if that failure is real.

Third-party tools worth a second look only if the plan changes:
- **DBOS** (MIT, Postgres, a library with no server) is the closest fit for the step engine, but it replaces the engine's decision loop and still re-runs an interrupted step from the start.
- **A sandbox with memory snapshots** (E2B, or Modal in alpha) would keep the agent process itself, but only by replacing OpenSandbox.
- **Pi Durable** is not a fit: it is its own agent loop, experimental, and has no Postgres store.

Two things to correct in the brief: the vendor is **Earendil** (`earendil-works`), not "Arendelle"; and Pi Durable is a runtime for agents built on Pi's own model loop, not a wrapper for an external CLI agent.

---

## Comparison table

"Hard crash" = the orchestrator process dies with no warning (kill -9, OOM). "Graceful" = a restart the orchestrator can prepare for (SIGTERM).

| Option | What it persists | What it needs from the agent runtime | Fit with Claude Code in an OpenSandbox sandbox | Hard crash / graceful | Maturity | License |
|---|---|---|---|---|---|---|
| **(a) Keep sandbox, re-attach** | Everything in the container, including the running process | Command id or a result sentinel the orchestrator can find again | Native: same Claude Code, same sandbox. Beside the Postgres engine | Both, if the container survives. Not a Docker host restart or sandbox expiry | Own code. Premise needs a test | n/a |
| **(b) Snapshot + `--continue`** | Filesystem and session file, not memory | A snapshot call and a "continue" prompt | Native. Extends ADR 0002 | Graceful: yes. Hard: only if `recover()` snapshots the live container | Verified for waits (ADR 0002) | n/a |
| **(c) WIP checkpoints** | Session file and a WIP bundle, copied out | Exec while Claude runs; restore step | Native. New storage in Postgres or the data dir | Both, and survives sandbox loss | Own code | n/a |
| Claude Code `--continue`/`--resume` (used today) | Conversation, tool calls and results, in a local JSONL | Same working directory, same machine | It is the mechanism (b) and (c) rely on | Process death: yes, if the file survives | Product feature | Proprietary CLI |
| Agent SDK `SessionStore` | Mirror of the session JSONL in your store (S3, Redis, Postgres examples) | Agent SDK `query()`, not the bare CLI | Replaces `claude -p` spawning; no filesystem | Hard crash: yes for the transcript only | Documented; SDK 0.3.x | No GitHub license shown; npm "SEE LICENSE IN README.md" (secondary, earlier repo note) |
| Claude Managed Agents | Event history, sandbox state, server-side | Anthropic's harness | Different product: replaces the whole agent step | Yes (hosted) | **Beta** | Hosted service |
| **Pi Durable** | Conversations, model turns, tool calls, tasks, your own documents | Pi's own agent loop (`Harness`) | Poor: replaces Claude Code with a Pi loop, or wraps it as a tool | Hard crash: yes, for its own loop | **Experimental**, 1.7.0 | MIT |
| Temporal | Event history; activity heartbeat details | Deterministic workflow code; activities retried | Beside or replacing the engine; sandbox not covered | Hard crash: yes (orchestration only) | Mature, v1.32.2 | MIT |
| Inngest | Step results, replayed | Steps as functions | Replaces the engine | Yes (orchestration only) | v1.53.0 | SSPL + Apache-2.0 after 3 years |
| Restate | Journal of actions and results in the server | A Restate server plus SDK handlers | Replaces the engine; extra server | Yes (orchestration only) | v1.8.1 | Server: BSL 1.1 (Apache-2.0 after 4 years); TS SDK: MIT |
| DBOS | Workflow inputs and step outputs in Postgres | Deterministic workflow code; idempotent steps | Closest to the stack (Postgres, library). Replaces the engine's decisions | Yes (orchestration only) | v5.7 | MIT |
| Trigger.dev | CRIU process checkpoint (cloud); cached subtask results | Its task runtime | Replaces the engine; checkpoints are cloud-only | Not for a crash (docs) | v4.8.10 | Apache-2.0 |
| Vercel Workflow | Event log; step results | `"use workflow"` / `"use step"` code | Replaces the engine | Yes (orchestration only) | 5.8.0 (maturity label not on the page read) | Apache-2.0 |
| LangGraph (JS) | Graph state per super-step in a checkpointer | A LangGraph graph | Replaces the engine; node restarts | Depends on durability mode | Mature | MIT |
| Cloudflare Agents fibers | Fiber row and `stash()` snapshot in Durable Object SQLite | Cloudflare Workers runtime | No: needs the Workers platform | Eviction: yes | agents 0.34.1 | MIT |
| E2B pause | Filesystem and memory, including running processes | E2B sandbox | Replaces OpenSandbox | Pause is planned, not crash recovery | Hosted + Apache-2.0 SDK | Apache-2.0 (repo) |
| Modal memory snapshot | Filesystem, memory, processes | Modal sandbox | Replaces OpenSandbox | Planned snapshot only | **Alpha** | Apache-2.0 (client) |
| Daytona pause | VM sandboxes: memory kept | Daytona VM sandbox | Replaces OpenSandbox | Planned only | Repo archived 2026-10-03; development moved to a private codebase | AGPL-3.0 (file at tag `v0.190.0`, absent from `main`; GitHub API shows none) |
| Fly Machines suspend | Whole VM (Firecracker) | Fly Machine | Replaces OpenSandbox | Planned only | First-party page read 2026-11-30 | flyctl: Apache-2.0 |
| OpenSandbox pause/resume | Docker: cgroup freeze. K8s: rootfs image (QEMU memory: experimental) | OpenSandbox | Already in use | Planned only | v1.3.0 (2026-11-30) | Apache-2.0 |

---

## What Pi Durable is, checked at the source

Source: package README, [`packages/durable/README.md`](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md) (main, commit `695d9f7`, read 2026-11-30), the [spec](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/docs/spec.md), the [changelog](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/CHANGELOG.md) and the GitHub API.

**What it is.** `@earendil-works/pi-durable`, "a durable agent harness" and "durable conversation, task, and document runtime for Pi" ([README L5](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L5), [package.json](https://github.com/earendil-works/pi/blob/main/packages/durable/package.json)). It lives in the `earendil-works/pi` monorepo, next to `pi-ai` (one API over many LLM providers), `pi-agent-core` and `pi-coding-agent`. Version 1.7.0, published with Pi 1.7.0 on 2026-11-27. Pi 1.0.0 was published on 2026-10-01 ([release](https://github.com/earendil-works/pi/releases/tag/v1.0.0)). Repo license: MIT ([GitHub API](https://api.github.com/repos/earendil-works/pi); README L1152). Status line: "**Experimental.** The API changes without notice between releases." ([README L3](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L3)). The changelog lists breaking changes in 1.6.0 and 1.6.1 ([CHANGELOG](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/CHANGELOG.md)).

**Claim check against the blog ([MindStudio, secondary](https://www.mindstudio.ai/blog/pi-durable-long-running-agents)).** The blog page links to no repo or docs.

| Blog claim | Source says | Verdict |
|---|---|---|
| Checkpointing | "Task: a durable state machine that saves a checkpoint at every step, so a restarted process continues from the last one." Conversations, model turns, tool calls and your own state "are committed to storage before anything is shown" ([README L5, L99](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L99)). A model request the process died during counts as a failed attempt and is retried. | Confirmed |
| Cautious tool replay | "Each call runs as its own durable task. Its intent is committed before `execute()` runs. If the process dies mid-call, the tool reruns on reopen only when it is declared `replay: "safe"`; otherwise the model gets an `interrupted` error result with the output committed so far." A replay-safe call cut off `restartLimit` times (default 5) ends with `restart_limit` ([README L336](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L336), [L265](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L265)) | Confirmed |
| Request IDs | A retried `submit` with the same `requestId` "returns the existing submission instead of submitting twice" ([README L129-138](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L129)). The README does not use the blog's "not exactly once end to end" sentence. It does say a replay-safe tool with external effects "still needs its own idempotency" ([L387](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L387)). | Confirmed, with the blog's caveat found only in the weaker form |
| Storage: memory, SQLite, JSONL | The README table lists five: Memory, IndexedDB, SQLite, JSONL, and Cloudflare Durable Object SQLite. SQLite: WAL with `synchronous = NORMAL`, "commits survive process crashes; the newest may be lost on power or host failure". JSONL: optional `fsync`; keeps the whole history in memory ([README L1022-1028](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L1022)). No Postgres backend. | Blog is incomplete. A custom backend is possible through a conformance suite ([L1062-1076](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L1062)) |
| Single-owner limit | "One process writes a storage at a time; there is no cross-process locking." A second process may open it read-only ([README L1051](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L1051), [L127](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L127)) | Confirmed |
| Coupling to Pi | The Harness runs its own agent loop. A built-in `pi.generation` task "calls the model" through `@earendil-works/pi-ai`; tools are its own (`read`, `write`, `edit`, `bash`) or ones you define ([README L7, L99, L294-296](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L99)). The package also builds on `@earendil-works/chord` for document state. | Strongly coupled to Pi's model loop. It is not a wrapper for another agent |

**Other facts from the README.**
- Tasks are a general primitive. `defineTask` takes named phases, a checkpoint and a sleep or a signal wait. "There is no sleep in the middle of a phase: a phase reruns from its top after a restart" ([README L140-162](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L140)). A signal wakes a sleeping task from outside, for example a person's answer ([L214-261](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L214)). That is a durable wait, close to the factory's Question and Approval request.
- A crash loop ends: once a task has been cut off `restartLimit` times it ends instead of running again ([L265](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L265)).
- It can run tools in an "execution environment" per conversation, such as a container ([README L531-545](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L531)). That is where a remote sandbox would plug in. Checked in spike D: no adapter for OpenSandbox or any external CLI agent; 0 mentions of OpenSandbox in the README and spec at `695d9f7`.
- Does `pi-ai` accept the Claude subscription token? Checked in spike D: `pi-ai` accepts `sk-ant-oat` tokens only through `ANTHROPIC_OAUTH_TOKEN` (not `CLAUDE_CODE_OAUTH_TOKEN`), and sends them with a spoofed `claude-cli` user agent and a "You are Claude Code" system block. Anthropic's legal page says developers building products should use API keys. The repo rule is at [`CODING_STANDARDS.md:19`](../../CODING_STANDARDS.md). Whether the factory's use is allowed is not settled.
- The `packages/coding-agent/src/experimental/durable` example existed from 2026-10-01 to 2026-10-12 (commits `5609b0d`, deleted by `7472cda`) and is not in the tree now. It was a local TUI agent on Pi's own loop.

**Fit.**
- It would not make **Claude Code** durable. Claude Code is an external process with its own loop. To use Pi Durable you either (1) replace Claude Code with the Pi agent, which changes the product the factory is built on, or (2) define a `run_claude` tool whose body calls the sandbox. In case (2) Pi Durable adds a second model loop on top, and the tool is the part that is not replay-safe, so after a crash it would only report "interrupted", the same result as today.
- It would not replace the Postgres step engine: no Postgres backend, one writer per store, experimental API.
- Its tasks and signals are a good design reference for the wait lifecycle. They are no reason to adopt it.

---

## Options with no new dependency

### (a) Keep the sandbox alive across the restart and re-attach

**What the sources say about the process surviving.**
- A sandbox is a separate Docker container. The orchestrator's own restart does not stop it. Sandbox lifetime is a TTL set at create time (`timeout`, 60 s minimum, [`opensandbox.ts:59`](../../apps/backend/src/opensandbox.ts); the factory passes the step timeout + 600 s, [`sandbox-runner.ts:211`](../../apps/backend/src/sandbox-runner.ts)). OpenSandbox can renew it ([`POST /sandboxes/{id}/renew-expiration`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/specs/sandbox-lifecycle.yml#L1207)). The server rebuilds its expiry timers for existing containers when it starts ([`docker_service.py:451`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/server/opensandbox_server/services/docker/docker_service.py#L451)).
- The factory runs Claude as a **foreground** command (`background: false`, [`opensandbox.ts:308`](../../apps/backend/src/opensandbox.ts)) and the shell redirects Claude's stdout and stderr to files in the sandbox ([`claude.ts:41`](../../apps/backend/src/claude.ts)). So no pipe to the orchestrator carries Claude's output.
- In execd, the command process is started by `Execute`, which builds its context from `context.Background()` with the request timeout, not from the HTTP request ([`ctrl.go:87-94`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/components/execd/pkg/runtime/ctrl.go#L87)). The HTTP handler's own context is used only for the event stream ([`controller/command.go:51-78`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/components/execd/pkg/web/controller/command.go#L51)). The runtime comment says "Observe exit independently of blocked init or output callbacks" ([`command.go:337`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/components/execd/pkg/runtime/command.go#L337)). By this reading, a dropped orchestrator connection does **not** kill the command.
- **Conflict to test:** the same file has a comment, "Genuine cancellation (timeout, client disconnect, Interrupt). Kill the whole process group" ([`command.go:313-317`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/components/execd/pkg/runtime/command.go#L313)). The code path that follows is a `ctx.Done()` case, and I found no code that cancels that context on client disconnect. Treat survival as **unverified until tested** (see "Open questions").

**How to find the command again.**
- A foreground command's id is only sent in the event stream's `init` event, which the factory does not store ([execd docs, command section](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/docs/architecture/data-plane/execd.md#L47)). The factory could instead start Claude with `background: true`: the call returns at once, then you poll `GET /command/status/{id}` and read `GET /command/{id}/logs` with a cursor. "Completed background output stays retrievable for 24 hours, and running commands are never cleaned up" ([execd docs L56-57](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/docs/architecture/data-plane/execd.md#L56), routes in [`router.go:120-125`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/components/execd/pkg/web/router.go#L120)). The command id would be stored on the step row.
- A simpler variant that keeps the foreground call: have the shell wrapper write a sentinel file with the exit code next to `result.json`, and poll that file through the file API (`download`, [`opensandbox.ts:381`](../../apps/backend/src/opensandbox.ts)).

**What would change in the factory.**

| Place | Change |
|---|---|
| `recover()` ([`engine.ts:247`](../../apps/backend/src/engine.ts)) | Do not delete a sandbox whose step was running. Record it so the retry can find it. Delete only sandboxes with no running step. |
| `sweepSandboxes` / `sandboxIsLive` ([`engine.ts:275-327`](../../apps/backend/src/engine.ts)) | Treat the carried-over sandbox as live for the retry step, or the sweep reaps it as an orphan. |
| `retry` / `createStep` ([`engine.ts:912`](../../apps/backend/src/engine.ts)) | Pass the interrupted step's `sandbox_id` to the new step. `sandboxEntry` already returns `{ adopt }` when `step.sandbox_id` is set ([`steps.ts:137-138`](../../apps/backend/src/steps.ts)). |
| `AgentSandbox.claude` ([`sandbox-runner.ts:512`](../../apps/backend/src/sandbox-runner.ts)) | Add a third case beside "fresh" and "restored": if a Claude command is still running, wait for it; if it finished, read `result.json`; if it died, run `claude --continue` with a short "you were interrupted, continue" prompt. Today `resume` is `this.restored \|\| round > 1` and `firstPrompt` would resend the full stage prompt ([`steps.ts:126-130`](../../apps/backend/src/steps.ts)). The transcript file is overwritten by `>` ([`claude.ts:41`](../../apps/backend/src/claude.ts)); a continued run must append. |
| Sandbox TTL | Renew the expiry on adopt. |

**Hard crash vs graceful.** Both work, because nothing needs to run at crash time. It does not help when the container is gone: Docker host restart, sandbox TTL expiry, or an OpenSandbox server that removes it.

**Verdict.** Best value: smallest change, keeps the process and the model turn in flight, needs no new service. Risk: it rests on a source reading that needs one experiment.

### (b) Snapshot on SIGTERM or at recovery, then continue the session

**What the sources say.**
- ADR 0002 verified, against OpenSandbox on 2026-11-26: a snapshot was ready in about 3 s, the restored sandbox ran in about 2.4 s, files and the Claude session file survived, a background process and in-memory state did not, and `claude -p --continue` resumed the same `session_id` ([ADR 0002](../../docs/adr/0002-waits-snapshot-the-sandbox.md)). Not yet verified there: disk per snapshot, and survival across a host restart.
- On the Docker runtime a snapshot is `docker commit` of the container ([`snapshot_runtime.py:261`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/server/opensandbox_server/services/docker/snapshot_runtime.py#L261)), stored as a local image, and the server recovers snapshot images after its own restart ([L247](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/server/opensandbox_server/services/docker/snapshot_runtime.py#L247)). The API says creation "may temporarily pause the sandbox" and needs a `Running` source ([spec L1093-1104](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/specs/sandbox-lifecycle.yml#L1093)).
- Claude Code: sessions "are saved continuously to local transcript files as you work"; a resumed session restores history, tool calls and results; "a tool that was still running when the previous process ended, for example in a crash, doesn't get rerun when you resume" ([Manage sessions](https://code.claude.com/docs/en/sessions#what-a-resumed-session-restores)). `claude -p --continue` includes `-p` sessions ([same page](https://code.claude.com/docs/en/sessions#-loop--p-agent-sdk-and-background-sessions)).
- Docker `pause` also exists as a sandbox API (`POST /sandboxes/{id}/pause`, [spec L1153](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/specs/sandbox-lifecycle.yml#L1153); [`container.pause()`](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/server/opensandbox_server/services/docker/docker_service.py#L1258)). It freezes the container in place. It does not outlive a host restart, and it does not give the orchestrator a way to re-attach to the stream (unverified).

**What would change.**

| Place | Change |
|---|---|
| Process start (`cli.ts`) | Add a SIGTERM handler. None exists today. It must stop new steps, then for each in-flight step interrupt Claude (execd `DELETE /command?id=`, which needs the command id, or `pkill` through a second command), snapshot, and record the snapshot id. |
| `recover()` | For each surviving sandbox of a running step: interrupt Claude, snapshot, record the id, then delete. This covers a hard crash if the container is still there. |
| `sandboxEntry` ([`steps.ts:137-142`](../../apps/backend/src/steps.ts)) | Today it restores a snapshot only when `run.wait_snapshot_id` is set **and** `run.feedback` is a wait reply for this stage. A crash snapshot needs its own record, or a field on the interrupted step. |
| `firstPrompt` ([`steps.ts:126-130`](../../apps/backend/src/steps.ts)) | With `sb.restored` true and no wait reply, it returns the full stage prompt again. Add an "interrupted, continue" prompt template (a core template in `core-templates.tsx`). |
| Snapshot lifetime | Delete the snapshot when the resumed step ends, as for waits ([`AgentSandbox.resume`](../../apps/backend/src/sandbox-runner.ts), line 393). Disk use per snapshot is unmeasured. |

**Hard crash vs graceful.** Graceful: yes, and the most predictable path. Hard crash: only through `recover()`, and only while the container exists. Snapshotting a container while Claude is writing the session file could capture a half-written last line. Stopping Claude first avoids that, but then the turn in flight is lost. Whether `--continue` copes with a torn last JSONL line is **unverified**.

**Verdict.** A good fallback and the right answer for planned restarts (deploys). It adds seconds and disk, and it loses the model turn in flight. It composes with (a): re-attach when the container is alive and the command is running; snapshot only when it must be stopped.

### (c) Periodic work-in-progress checkpoints

**Idea (not from a source).** While Claude runs, every N minutes the orchestrator runs a second exec in the sandbox that (1) writes the work tree to a bundle without disturbing the agent's git index, and (2) downloads the Claude session file `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` ([where transcripts live](https://code.claude.com/docs/en/sessions#where-transcripts-are-stored)). Both go to the run's data directory or Postgres. On interruption: new sandbox, restore the tree, put the JSONL in the same encoded-cwd directory (the cwd is fixed at `/workspace/repo`), run `claude -p --continue` or `--resume <id>`. The docs support moving a session file: "Persist `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` from the first run and restore it inside any directory under `~/.claude/projects/` on the new host before calling `resume`" ([Work with sessions, Resume across hosts](https://code.claude.com/docs/en/agent-sdk/sessions#resume-across-hosts)). Whether a second exec runs next to a foreground command in execd: **unverified** (separate HTTP request, so probably).

**Constraints in this repo.**
- Work is committed and bundled only when the step ends ([`steps.ts:379-392`](../../apps/backend/src/steps.ts)). A WIP bundle must never reach the push broker, the tamper check or the verifier. Keep it as a restore artifact only.
- The same session-file copy is what the Agent SDK `SessionStore` automates, but only for the SDK's `query()`, not for the bare CLI the factory spawns.

**Hard crash vs graceful.** Both, and also sandbox loss. Cost: a loss window of up to N minutes, extra code, and a new store with retention rules.

**Verdict.** Build it last, and only for the failure (a) and (b) cannot cover: the sandbox or the Docker host is gone.

---

## Third-party tools

### Pi Durable
See the section above. Maturity: experimental, 1.7.0, MIT. Fit: no.

### Temporal
- **Persists:** each Workflow Execution "carries a complete, durable record of what happened"; after a Worker crash "the Temporal Service hands the work to another Worker" that "replays the Event History and resumes at the line where execution stopped" ([Why Temporal](https://docs.temporal.io/evaluate/why-temporal)).
- **Needs:** deterministic Workflow code. "A Workflow Definition must be deterministic to support replay." External calls, LLM calls included, belong in Activities, which "execute outside the replay path and are automatically retried" ([Workflow Definition](https://docs.temporal.io/workflow-definition)).
- **Mid-activity state:** a retry "starts from the initial state, unless your code uses a Heartbeat detail payload for checkpointing"; the last heartbeat details are given to the next attempt. The docs advise idempotent activities ([Activities](https://docs.temporal.io/activities)). This is the one primitive in this survey that lets a crashed attempt resume its own work, and the "work" would be the sandbox id and command id of option (a).
- **Fit:** it would sit beside or replace the Postgres engine and needs a Temporal service. It adds nothing for the sandbox, so (a) is still required. It conflicts with ADR 0003's pure-function engine only by replacing it. Mature: server v1.32.2 (2026-11-02), TypeScript SDK 1.27.0; MIT ([GitHub API](https://api.github.com/repos/temporalio/temporal)).

### Inngest
- **Persists:** step results. "Inngest resumes a run by replaying your handler and returning saved step results, so completed work does not run again." A failed step is retried while attempts remain; the docs warn that a step can succeed before its result is saved, so steps must be idempotent ([How functions are executed](https://www.inngest.com/docs/learn/how-functions-are-executed)).
- **Limits:** a step may run up to 2 hours, bounded by the function host's timeout (Inngest limits page, spike D). The self-hosted limit is not stated.
- **Deployment:** self-hosts "as a single binary, with SQLite or Postgres as the backing store" (same page).
- **License:** the repo's license file is the Server Side Public License with an Apache-2.0 "future license" effective on the third anniversary of each release ([`LICENSE.md`](https://github.com/inngest/inngest/blob/main/LICENSE.md)). The GitHub API shows `NOASSERTION`. Release v1.53.0 (2026-11-12).
- **Fit:** replaces the engine; same gap for the sandbox.

### Restate
- **Persists:** "Restate tracks every step of your code execution in a journal", recording both the action and its result; the server stores state and history; after a crash it "replays the journal, skipping completed steps" ([Durable execution](https://docs.restate.dev/concepts/durable_execution)).
- **Side effects:** wrap them in `ctx.run`. When a connection drops mid-`ctx.run`, a new attempt starts and the old one keeps running: "Its result is discarded, but its side effects still happen" ([Durable steps, TypeScript](https://docs.restate.dev/develop/ts/durable-steps)). That is the exact behavior of a leftover Claude process, which the factory would still have to handle. By default it suspends an invocation after more than a minute without journal entries; a 3-minute LLM call needs raised timeouts (same page).
- **Deployment:** a separate server in front of your services (a single Rust binary) plus an SDK in your app.
- **License:** server BSL 1.1 with Change License Apache-2.0 4 years after release; the use grant forbids offering a public Restate platform service ([`LICENSE`](https://github.com/restatedev/restate/blob/main/LICENSE)). TypeScript SDK MIT. Server v1.8.1 (2026-10-21).
- **Fit:** replaces the engine and adds a server. No.

### DBOS
- **Persists:** "Every workflow input and step output is durably stored in the system database" (Postgres). One write per step, two per workflow ([Architecture](https://docs.dbos.dev/architecture)).
- **Recovery:** at startup it scans for pending workflows, re-runs them with saved inputs, returns saved outputs for finished steps, and continues at the first step with no checkpoint. A step in flight when the process died runs again ("Steps should be idempotent"). "The workflow function must be deterministic" (same page).
- **Deployment:** a library; "no separate orchestration server and no infrastructure required besides Postgres" (same page). TypeScript SDK `dbos-transact-ts` v5.7 (2026-11-24), MIT ([GitHub API](https://api.github.com/repos/dbos-inc/dbos-transact-ts)).
- **Fit:** the best structural match for a Postgres stack. But it replaces the decision loop in `engine.ts` (ADR 0003) with workflow code, and the interrupted `runImplement` step would still start over. It would not fix the problem alone.

### Trigger.dev
- **Persists:** on Cloud, a CRIU process checkpoint: "memory, CPU registers, and open file descriptors", compressed to disk, restored "into a new execution environment" while the task waits on a subtask or a wait of 60 s or more ([How it works](https://trigger.dev/docs/how-it-works)). Retries after a thrown error restart the task, with cached results for finished subtasks. The page describes no crash recovery for a running task.
- **Self-hosting:** the feature table lists **Checkpoints: Cloud yes, self-hosted no** ([self-hosting overview](https://github.com/triggerdotdev/trigger.dev/blob/main/docs/self-hosting/overview.mdx)).
- **License and maturity:** Apache-2.0, v4.8.10 (2026-11-23).
- **Fit:** its checkpoints cover waits, which the factory already handles with ADR 0002. No.

### Vercel Workflow DevKit (Workflow SDK)
- **Persists:** step outputs in an event log; workflow code "gets re-run multiple times", so it must be deterministic; a suspended workflow uses no compute; steps retry up to 3 times by default ([Workflows and steps](https://workflow-sdk.dev/docs/foundations/workflows-and-steps)). Outside Vercel (spike D): `@workflow/world-postgres` 5.5.0 exists (Apache-2.0). It is labelled a reference implementation without authentication, uses Graphile Worker, and is at-least-once. A step duration limit and a maturity label are not stated on the pages read.
- **License:** Apache-2.0 ([GitHub API](https://api.github.com/repos/vercel/workflow)); `workflow@5.8.0` (2026-11-24).
- **Fit:** replaces the engine; gap unchanged.

### LangGraph (JS)
- **Persists:** a checkpoint of graph state per thread. "Nodes before the checkpoint are skipped", and after a node failure "LangGraph stores pending checkpoint writes from any other nodes that completed successfully at that super-step" ([Checkpointers](https://docs.langchain.com/oss/javascript/langgraph/checkpointers.md)).
- **Durability modes:** `exit` (state saved only when the run exits), `async` (small risk of lost checkpoints on a crash), `sync`. "A process crash mid-run can still lose recent checkpoints" applies to `async` mode, not to every mode (spike D). For an error the page says LangGraph "retries unfinished work". The quote "the interrupted node starts again from its beginning" describes answering an `interrupt()`, not crash recovery.
- **Postgres:** `PostgresSaver` is named ([Persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence)); `langgraphjs` MIT.
- **Fit:** it is a graph framework for a model loop. A node that calls Claude in a sandbox restarts from its start. No.

### Cloudflare Agents (fibers)
- **Persists:** `runFiber()` "registers a task in SQLite", and `stash()` stores a JSON snapshot; after eviction `onFiberRecovered()` runs and "The original lambda is gone", so resume logic lives in the hook ([Durable execution with fibers](https://developers.cloudflare.com/agents/agent-class/durable-execution/)). "`keepAlive()` reduces the chance of eviction. `runFiber()` makes eviction survivable."
- **Needs:** the Workers/Durable Object runtime. The page does not state maturity. `agents@0.34.1`, MIT.
- **Fit:** no, and the design (checkpoint JSON and resume in a hook) is the same as (c).

### Claude Agent SDK, Claude Code sessions, background sessions
- **Sessions:** "Sessions persist the **conversation**, not the filesystem." Transcripts are JSONL under `~/.claude/projects/<encoded-cwd>/`, "Same machine only" unless you move the file or use a store ([Work with sessions](https://code.claude.com/docs/en/agent-sdk/sessions)).
- **`SessionStore`:** an adapter with required `append` and `load`; the SDK writes locally first and then forwards each batch ("dual-write"); batches can be dropped after 3 attempts, with a `mirror_error` message; reference adapters for S3, Redis and Postgres are in the SDK repo ([Session storage](https://code.claude.com/docs/en/agent-sdk/session-storage)). It conflicts with `persistSession: false` and file checkpointing. It applies to `query()`, so using it means moving from `claude -p` to the SDK.
- **File checkpointing / `/rewind`:** tracks Claude's own edit-tool changes only; Bash changes and subagent edits are not tracked ([Checkpointing](https://code.claude.com/docs/en/checkpointing#limitations)). Not a crash-recovery tool.
- **Hosting guide:** "Local containers are ephemeral"; for sessions that sit idle, it recommends the hybrid pattern (a store plus resume) ([Hosting the Agent SDK](https://code.claude.com/docs/en/agent-sdk/hosting#session-and-state-persistence)).
- **Background sessions (`claude --bg`, agent view):** a supervisor restarts a process that "exited unexpectedly" from the saved conversation, and background shell commands carry over ([Agent view](https://code.claude.com/docs/en/agent-view)). The supervisor lives in the container, so it does not help when the orchestrator dies. Whether it would help re-attach: **unverified**.
- **Maturity and license:** `claude-agent-sdk-typescript` v0.3.332 (2026-11-25), still 0.x; GitHub shows no license.

### Claude Managed Agents
- Anthropic runs the agent loop; sessions "resume cleanly after pauses, and store conversation history, sandbox state, and outputs server-side"; sandboxes can be Anthropic-managed or self-hosted; the whole service can also be self-hosted ([Overview](https://platform.claude.com/docs/en/managed-agents/overview)). Status: **beta**. The overview lists a Console API key as a requirement; the repo rule is "Claude runs only on `CLAUDE_CODE_OAUTH_TOKEN`. Never set `ANTHROPIC_API_KEY`" ([`CODING_STANDARDS.md:19`](../../CODING_STANDARDS.md)). Conflict not resolved here. It replaces the agent step, not just adds durability. No for now.

### Sandbox platforms with snapshots (all would replace OpenSandbox)
- **E2B:** pause saves "not only state of the sandbox's filesystem but also the sandbox's memory", so "all running processes". About 4 s per GiB of RAM to pause, about 1 s to resume. No default time limit on a paused sandbox. Clients are disconnected on pause ([Persistence](https://docs.e2b.dev/sandbox/persistence)). It is an explicit pause, not crash recovery. Apache-2.0 repo ([GitHub API](https://api.github.com/repos/e2b-dev/E2B)).
- **Modal:** filesystem snapshots do not capture processes. Memory snapshots keep "All running processes ... in the same state", but are flagged **alpha**, expire after 7 days, terminate the sandbox, close open TCP connections, and cannot be taken "while an exec command is still running" ([Sandbox snapshots](https://modal.com/docs/guide/sandbox-snapshots)). A running Claude command blocks a memory snapshot. Spike D adds: "any background processes launched by an exec call will not be properly restored after a snapshot", and restore works only on the same exact instance type. A Claude process started by `exec` would not be kept.
- **Daytona:** stop keeps the filesystem and clears memory. Pause on VM sandboxes keeps "memory intact", "all processes" ([Persistence](https://www.daytona.io/docs/en/persistence)). The GitHub repo was archived on 2026-10-03 ("core development has moved to a private codebase"). Its license is AGPL-3.0 (file at tag `v0.190.0`, absent from `main`; the GitHub API shows none). Daytona's Persistence page was not re-read in spike D.
- **Fly Machines suspend:** Firecracker snapshot of CPU, memory and file handles; machines of 2 GB or less (the first-party page says 2 GB; the 4 GB remark is unchecked); a resume is not guaranteed and can fall back to a cold boot; network connections look live after resume. First-party page read in spike D: [docs.fly.io/reference/suspend-resume](https://fly.io/docs/reference/suspend-resume/).
- **OpenSandbox itself:** Docker runtime has `pause` and `commit`-based snapshots (above). On Kubernetes, pause commits the rootfs to an OCI image; "Running processes / memory: Rootfs mode: no"; process memory only in an **experimental** QEMU-in-runc mode ([Pause and Resume guide](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/docs/guides/pause-resume.md#what-is-preserved), [QEMU VMState guide](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/docs/guides/qemu-vmstate-snapshots.md)). The same guide says changes after the last successful snapshot "are not automatically snapshotted" when a container is killed, and that Docker-side recovery is "best-effort" ([Durability and abnormal termination](https://github.com/opensandbox-group/OpenSandbox/blob/e4f9a844b7c61f850bfd2eb25f39e5e88559ab07/docs/guides/pause-resume.md#durability-and-abnormal-termination); Kubernetes text, applied to Docker by analogy: unverified). OpenSandbox 1.3.0 was released on 2026-11-30; the factory pins `release-1.2.0` ([`deploy/docker-compose.yml:51`](../../deploy/docker-compose.yml)). Spike C compared 1.3.0 with 1.2.0: see "Spike results" below.

---

## Spike results (2026-11-30)

Four spikes ran after the first pass. Each has its own note with commands and outputs. Read the note before relying on a number.

| Note | Method | Questions |
|---|---|---|
| [`spikes/A_opensandbox.md`](spikes/A_opensandbox.md) | Experiments on a separate OpenSandbox `release-1.2.0` stack | 1, 2, 4, 5 |
| [`spikes/B_claude_sessions.md`](spikes/B_claude_sessions.md) | Real Claude Code (2.1.332) runs on the host, in a scratch directory | 3, 12 |
| [`spikes/C_stop_and_1_3_0.md`](spikes/C_stop_and_1_3_0.md) | Reading code, config and release notes | 6, 7 |
| [`spikes/D_third_party_recheck.md`](spikes/D_third_party_recheck.md) | Re-reading primary sources in full | 8 to 11 |

**Resolved**

1. **Disconnect survival (Q1): yes.** A foreground command kept running and finished after the client was killed (SIGKILL and a dropped TCP connection), with and without `setsid nohup`. The client never gets the exit code and cannot re-attach without the command id, so the outcome must come from files (the `result.json` or a sentinel). Tested with shell loops, not a real `claude -p`. Spike C reads the same behavior in 1.3.0 and calls the "client disconnect" comment in execd stale.
2. **Second exec beside a foreground command (Q2): yes.** A second command, an upload, two downloads and a second long foreground command all worked, and the first command finished on time.
3. **Resume after a damaged session file (Q3): works.** `claude -p --continue` and `--resume` resumed all 11 damaged-file runs (cut last line, cut assistant line, file ending after a `tool_use`, two real `kill -9`). A cut assistant line is dropped silently. A dangling `tool_use` gets a synthetic "outcome is unknown" result. Gotchas: after a kill with a background task running, the resume stream had two `result` events and the first was empty; a killed `claude` leaves its tool child processes running. Neither real kill produced a torn line, so torn-line cases rest on hand-made damage.
4. **Live snapshot while a process writes (Q4): partial.** The server pauses the container for about 1 s. No lines were lost in 13 trials. A half-written last line appeared in 3 of 8 trials, only when the writer wrote one logical line in two writes. How Claude writes its session file was not tested.
5. **Snapshot disk size (Q5): partial.** An unchanged sandbox adds about 0 MB and snapshots in about 2 s. With 500 MB added, the snapshot took about 24 s and about 1049 MB of host disk (about 2x the data). A second snapshot of the same sandbox added 27 MB. Deleting a snapshot through the API frees the disk; a shared layer is freed with the last snapshot using it. Survival across a Docker host restart is **not tested**.
6. **Shutdown time (Q6): 10 s.** `docker inspect` shows `StopTimeout=null` and `StopSignal=""`, so Docker's 10 s default and SIGTERM apply. PID 1 is `tini`, which forwards SIGTERM to Node. No handler exists, so Node exits at once. Deploys run `docker compose up -d --no-build --wait` after retagging `factory:local`; nothing waits for running steps.
7. **OpenSandbox 1.3.0 (Q7): not a prerequisite.** 1.2.1 (kept in 1.3.0) lets Docker snapshot a paused sandbox, which helps (b). 1.3.0 makes renew and expiry safe against each other, which helps (a). The factory's API calls do not break. Risks to check before an upgrade: `execd_run_as_init` flips to on, the server dials published ports differently (`publish_host`), and the server-proxy path the factory uses is deprecated. Correction to the (a) section above: the log cursor is a byte offset, not a line number as the 1.2.0 spec says. `GET /command/{id}/logs` still rejects foreground commands, and the command registry is in memory.
8. **Pi Durable, Inngest, Vercel, Daytona, Fly and the rest (Q8 to Q11):** re-read in spike D. The corrections are applied in the sections above. Nothing changes the ranking.
9. **Claude background sessions (Q12):** `claude --bg` works in 2.1.332. After the launching shell was killed, a new shell read the state (`claude agents --json`), output (`claude logs`) and result. It is not a drop-in for `claude -p`: it rejects `-p`, needs an interactive trust acceptance and a supervisor daemon, gives no structured result stream, and `-p --resume` is refused while the worker is alive.

**Other spike A findings**
- Two OpenSandbox servers on one Docker host see each other's sandboxes. A second server listed the live factory's sandbox.
- Concurrent sandbox creates collided on a port once; one restore failed with HTTP 500 "Egress sidecar container failed to start".
- `pkill`, `pgrep` and `ps` are not in `node:22-bookworm-slim`, so a graceful stop of Claude inside a sandbox cannot use them.

**What this changes in the ranking**
- **(a) Keep the sandbox and re-attach** is now backed by experiment. The process survives, a second exec works, and a plain `claude --continue` is a safe fallback if the process died. It stays first.
- **(b) Snapshot** is weaker than first thought as a SIGTERM action: 10 s is too short for a real checkout. Update after T3 (second round below): a sandbox with this factory's installed dependencies takes 92 to 96 s to snapshot with the container paused for 88 to 94 s, so even a 90 s grace is too short.
- **A drain step in the deploy** (wait for running steps before recreating the container) needs no engine change and was not in the first ranking. It prevents the loss you saw, but not a crash. Update: the proposal does not use it, because a step can run for hours and re-attach makes it unnecessary.
- **(c) Checkpoints** are still the last resort.

## Second round (2026-11-30): T1 to T5 and X1

Six more experiments, each with its own note. The design that follows from all of them is in [`proposal_recover_and_deploy.md`](proposal_recover_and_deploy.md).

| Note | Question | Answer |
|---|---|---|
| [`spikes/T1_standin_disconnect.md`](spikes/T1_standin_disconnect.md) | Does a stand-in `claude -p` (same redirects, held outbound socket, 130 s) survive the client being dropped, and is an exit sentinel readable afterwards? | Yes, 2 of 2 (client `SIGKILL`, TCP drop). Transcript 132 of 132 lines, sentinel `0`. A real `claude -p` is still untested. |
| [`spikes/T2_session_file_writes.md`](spikes/T2_session_file_writes.md) | Does Claude write one line per `write()`? | No: 1 to 11 whole lines per `write()`, about 10 per run. 0 of 90 lines split (3 traced runs). A kill inside a write could tear a line (not tested on Claude). |
| [`spikes/T3_snapshot_timing.md`](spikes/T3_snapshot_timing.md) | Snapshot time on an implementer-sized sandbox? | Repo only: 4.1 s, paused 1.6 s. With 1 GB of `node_modules` (this factory's runner installs it): 92 to 96 s, **paused 88 to 94 s**, about 1.4 GB of disk, all freed on delete. Option (b) at `SIGTERM` is not viable. |
| [`spikes/T4_compose_recreate.md`](spikes/T4_compose_recreate.md) | What does compose give the old container? | The full `stop_grace_period` (10.0 s; 90.1 s with 90 s) for `stop`, `up --force-recreate` and `down`; the new container starts after the old one exits. A clean exit returns at once. The factory has no handler and exits in about 0.3 s. |
| [`spikes/T5_opensandbox_1_3_0.md`](spikes/T5_opensandbox_1_3_0.md) | Does 1.3.0 work with the factory's config? | Yes: create, run, drop, snapshot, restore, delete. `execd_run_as_init` default changes PID 1 to execd; `publish_host` works. Two restores failed at random: the server picked a host port already in use (same on 1.2.0 in spike A). |
| [`spikes/X1_server_restart_and_renew.md`](spikes/X1_server_restart_and_renew.md) | Does restarting the OpenSandbox server kill sandboxes? Does renew work? | No (1.2.0 and 1.3.0): the agent kept running and finished. Renew works with `{"expiresAt": ...}`. |

## Still open

1. **A real `claude -p` running in an OpenSandbox sandbox** while the client drops (T1 used a stand-in).
2. **Snapshot survival across a Docker host restart**, and what happens to sandbox containers then. Not tested: it would restart the Docker daemon the live factory runs on.
3. **Whether live and staging collide on host ports.** Both servers use `port_range` 40000 to 41000 on one host; T5 showed a collision inside one server. Not tested across the two.
4. **`claude --bg`:** worktree isolation, how the token reaches the supervisor, and the daemon dying. Not pursued: it is not a drop-in for `claude -p` (spike B).
5. **Not re-read in spike D:** Daytona's Persistence page, E2B's repo license, the Cloudflare `agents` version, Pi's `packages/env` beyond its file list.
6. **The design's own untested parts** (listed in the proposal's "Open items"): `dead` detection in the exit-file protocol, a staging acceptance run, goal-round replay.
