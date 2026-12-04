# Spike D: re-check of the third-party claims in `durability_options.md`

Date: 2026-11-30. Scope: items 8 to 11 of the brief. Companion to [`../durability_options.md`](../durability_options.md).

**Method.** The first pass read many pages through a summarizing fetch tool. This pass saved each page or file as text with `curl` under `/tmp/spike-d/` (one directory per topic; nothing run or installed) and read the text. Pi files were read at two exact commits: `695d9f70fd0c8e772bfdcbcd554680efd4e094be` (used by the first pass) and current `main` = `25c513882a7b1c2e60730c21c5b27c07105bbb0f` (2026-11-30 14:34 UTC). Search used only generic terms.

**Limits of this pass.**
- The unauthenticated GitHub API rate limit (60 per hour) ran out part-way. After that I read GitHub HTML pages and `raw.githubusercontent.com` files instead of API JSON. Where a license or archive flag below came from the API before the limit, it says so.
- Large doc pages (Temporal, Trigger.dev, E2B, Modal, Cloudflare, LangGraph) were saved in full, then read by searching for every sentence the report relies on and reading the text around it. I did not read each page line by line. The two shorter pages that carry the main claims (Restate "Durable Steps", DBOS "Architecture" recovery section, LangGraph "Persistence") were read in full.
- Nothing here was tested by running the tools.

Tags: **(source)** = tool's own code or repo file. **(docs)** = vendor's official docs. **(secondary, unverified)** = anything else.

---

## Item 8. Pi Durable

### 8(i) Does any adapter, example or doc target an external CLI agent or a remote sandbox?

**Result: confirmed (no).** Pi Durable only wraps Pi's own model loop. No adapter for Claude Code or any external CLI agent, and none for OpenSandbox.

**Evidence.**
- README opening: "A durable agent harness. Conversations, model turns, tool calls, and your own state are committed to storage before anything is shown." ([`packages/durable/README.md` L5 @695d9f7](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L5)) (source)
- The package depends on `@earendil-works/pi-ai`, `chord`, `pi-codemode`, `pi-schema`, `pi-telemetry`, `photon`, `diff`. No dependency on any CLI-agent or sandbox SDK ([`package.json` @695d9f7](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/package.json)). (source)
- The strings `opensandbox` and `OpenSandbox` occur 0 times in the README and 0 times in `docs/spec.md` at 695d9f7. (source, searched in the saved files)
- Tool environment hook: "`env` builds the execution environment for each tool call ... so one function serves a directory per conversation or a container per conversation" ([README L533](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L533)). It also mentions `RemoteExecutionEnv` from "pi-env" ([README L560](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L560)); `packages/env` in the monorepo is a Rust daemon plus a TS client ([tree](https://github.com/earendil-works/pi/tree/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/env)). I did not read `packages/env` beyond its file list, so what it can reach is **not confirmed**. It is a tool-execution environment for Pi's own tools, not an agent adapter.
- Example 28 is the only "sandbox" example. Its own comment: "Here a sandbox is a directory; a hosted product would return an ExecutionEnv that runs inside the conversation's container." ([`test/examples/28-sandbox-per-conversation.ts` L1-3 @695d9f7](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/test/examples/28-sandbox-per-conversation.ts#L1)) (source). Examples 00 to 47 are listed in [the examples folder](https://github.com/earendil-works/pi/tree/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/test/examples); none is named for Claude Code or an external agent.

**Effect on the recommendation.** None. Confirms "Pi Durable is not a fit". It would only help if the factory replaced Claude Code with Pi's agent.

### 8(ii) What does it persist, and where does a resumed run start?

**Result: confirmed (as in the first pass), with one more detail.**

**Evidence.**
- Persists: conversations, model turns, tool calls and the app's own state, "committed to storage before anything is shown" (README L5, quoted above).
- Resume: "If the process dies mid-turn, reopening the storage picks the work up where it stopped; a model request it died during counts as a failed attempt and is retried" (README L5).
- Tool call cut off mid-way: "Its intent is committed before `execute()` runs. If the process dies mid-call, the tool reruns on reopen only when it is declared `replay: "safe"`; otherwise the model gets an `interrupted` error result with the output committed so far." ([README L336](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L336))
- Task phases: "There is no sleep in the middle of a phase: a phase reruns from its top after a restart, so work after the wait goes in the next phase, and what it needs goes in the checkpoint." ([README L162](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L162))
- Runnable proof of this: example 12 closes the harness after tick 2 is printed but before its checkpoint is saved. After reopen, "Tick 2 runs again because its outcome was never saved, but its memo says it was already printed." ([`12-recovery.ts` L84-86](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/test/examples/12-recovery.ts#L84))
- Stores: SQLite (Node), JSONL, Memory, IndexedDB, Cloudflare DO SQLite. One writer per storage ("One process writes a storage at a time; there is no cross-process locking", [README L1051](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/README.md#L1051)). (source)
- Version 1.7.0, [2026-11-27](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/durable/CHANGELOG.md); status "**Experimental.** The API changes without notice between releases." (README L3).

**Effect on the recommendation.** None. A tool call that is not `replay: "safe"` comes back as "interrupted". That is the same outcome as today's `retry`, so wrapping `sb.claude(...)` in a Pi tool gives no resume of the call itself.

### 8(iii) Can `pi-ai`'s Anthropic path use an OAuth token? What do Anthropic's terms say?

**Result: corrected (the first pass said "unverified"; it can now be settled).**
- **Technical:** yes. `pi-ai` accepts a subscription OAuth token, but through its own env name, not the factory's. It reads `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`. It does not read `CLAUDE_CODE_OAUTH_TOKEN` (0 matches in the four Anthropic files). It also has its own browser login ("Anthropic (Claude Pro/Max)").
- **How it sends the token:** if the key contains `sk-ant-oat`, it sends a Bearer header and sets `user-agent: claude-cli/2.1.322`, `x-app: cli`, and a first system block "You are Claude Code, Anthropic's official CLI for Claude." So it presents itself as Claude Code.
- **Terms:** Anthropic's page says developers building products should use API keys, and third parties may not route requests through subscription credentials for their users. Whether the factory's own use is allowed under that page is **not settled here** and is a question for the owner (or Anthropic sales).

**Evidence.**
- Env names: [`env-api-keys.ts` L29-30](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/ai/src/env-api-keys.ts#L29), used by [`providers/anthropic.ts`](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/ai/src/providers/anthropic.ts) (`for (const envVar of [ANTHROPIC_OAUTH_TOKEN_ENV, ANTHROPIC_API_KEY_ENV])`). (source)
- Token handling: `function isOAuthToken(apiKey) { return apiKey.includes("sk-ant-oat"); }` ([`api/anthropic-messages.ts` L1141](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/ai/src/api/anthropic-messages.ts#L1141)); headers at [L1178-1198](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/ai/src/api/anthropic-messages.ts#L1178) (`"user-agent": \`claude-cli/${claudeCodeVersion}\``, `"x-app": "cli"`); system prompt at [L1375-1383](https://github.com/earendil-works/pi/blob/695d9f70fd0c8e772bfdcbcd554680efd4e094be/packages/ai/src/api/anthropic-messages.ts#L1375) ("For OAuth tokens, we MUST include Claude Code identity"). (source)
- Anthropic terms, first-party page [Legal and compliance, "Authentication and credential use"](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) (docs, read 2026-11-30):
  - "**OAuth authentication** is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."
  - "**Developers** building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users."
  - "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code as described under *Can customers offer Claude Code in their products?* above."
  - Same page, hosted Claude Code: "The Claude Code binary must not be modified" and "Customers may not pay for, resell, or intermediate Claude usage on their end users' behalf."
- Repo Claude auth rule (the "Claude auth rule" the brief asked about):
  - [`CODING_STANDARDS.md:19`](../../../CODING_STANDARDS.md): "Claude runs only on `CLAUDE_CODE_OAUTH_TOKEN`. Never set `ANTHROPIC_API_KEY`; never use `--bare`."
  - [`docs/running.md:145`](../../../docs/running.md): "`CLAUDE_CODE_OAUTH_TOKEN=...` # from `claude setup-token` (subscription). Never an API key."
  - [`docs/running.md:575`](../../../docs/running.md): "Claude receives `CLAUDE_CODE_OAUTH_TOKEN` ... only in the environment of the one command that runs it. `ANTHROPIC_API_KEY` is unset; the factory refuses to start if it is set."
  - Reading: the rule limits Claude to the subscription token and bans API keys. A Pi loop would need `ANTHROPIC_OAUTH_TOKEN` (a different variable) or the API-key variable. Using the subscription token in `pi-ai` would send it from a client that imitates Claude Code. That is a different thing from the real, unmodified binary that the page above allows. I judge it conflicts with the spirit of the repo rule and the Anthropic page; it is a judgment, not a ruling.

**Effect on the recommendation.** Strengthens "not a fit". Pi Durable would also force a decision about auth that the factory has not made.

### 8(iv) The `packages/coding-agent/src/experimental/durable` example

**Result: confirmed it existed; refuted that it exists now.** The path is in git history only. It is a local TUI coding agent on Pi Durable's own loop, not an adapter for another agent.

**Evidence.**
- Absent at the commit the first pass used and at current main: a full recursive tree listing at `695d9f7` and at `25c5138` shows only `packages/coding-agent/src/experimental/source-resolver.ts` under `experimental/`. (GitHub tree API, read before the rate limit.)
- History: [commit `5609b0d`](https://github.com/earendil-works/pi/commit/5609b0d6c0) "feat(coding-agent): experimental TUI coding agent on pi-durable" (2026-10-01) added it. [commit `7472cda`](https://github.com/earendil-works/pi/commit/7472cda0d6e51dfbf53c03f46b47aa42ac64bf64) (2026-10-12) deleted it: "Deletes packages/client, packages/protocol (CBOR codec), packages/server, coding-agent's src/experimental (except source-resolver.ts ...)". That commit removes `experimental/durable/{README.md,harness-setup.ts,main.ts,prompt.ts,runtime.ts,sessions.ts,subagent.ts,tui.ts}`.
- What it was, from its README at the parent commit (read as text): "A small local coding agent on `@earendil-works/pi-durable`. One process owns the model runtime, the durable Harness, its SQLite storage, and the TUI ... the agent itself is the durable Harness with its built-in `CodingTools`." Kill-and-continue: "Kill the process in the middle of a tool call and start it again with `--continue`: the interrupted call gets an interrupted result and the turn finishes." Its runtime uses `NodeExecutionEnv` (local directory) only. No `claude`, no sandbox adapter. (source, at the parent of `7472cda`; permalink: [`experimental/durable/README.md` @2ee5c1e](https://github.com/earendil-works/pi/blob/2ee5c1e56d51694d113c3f1f1c9c2d7386cbfacd/packages/coding-agent/src/experimental/durable/README.md).)

**Effect on the recommendation.** None. The "named in a search result" example is not a lead for durable Claude Code.

---

## Item 9. Inngest and Vercel Workflow

### Inngest: step duration

**Result: corrected.** The first pass said "no step duration limit found". The limit is in the docs: **a step can run up to 2 hours, bounded by the function host's own timeout.** The page is written for Inngest Cloud. A statement for self-hosted Inngest: **not confirmed**.

**Evidence.**
- [Durable Execution limits, "Platform limits"](https://www.inngest.com/docs/usage-limits/inngest) (docs): "Step timeout | Up to 2 hours, subject to the function host's shorter timeout | Check the host's timeout. Split long work into steps where needed." And: "Inngest's **2-hour step ceiling** does not extend a shorter host timeout."
- Same page, run length: "Maximum function run length, including sleeps: 30 days (Free) / 90 days / 366 days / custom."
- Self-hosting page ([Self-hosting Inngest](https://www.inngest.com/docs/self-hosting)): a single CLI binary; "SQLite for persistence" by default; `--postgres-uri` for an external Postgres. It states **no** step-duration limit and no flag that changes it. So whether the 2-hour ceiling applies to a self-hosted server is not stated.
- Failure semantics ([How functions are executed](https://www.inngest.com/docs/learn/how-functions-are-executed)): a failed step is retried "from the point of failure with the state of all previous step executions. The step is re-executed ..." (step 14, re-read in full text).

**Effect on the recommendation.** Small. A 20 to 60 minute agent step fits the stated ceiling, so Inngest could host one long step. But a crash inside that step still re-executes it from its start, so the conclusion "orchestration engines do not fix the 4 lost minutes" stands.

### Vercel Workflow DevKit outside Vercel

**Result: corrected.** The first pass said "does not cover running outside Vercel (unverified)". There **is** a Postgres "world", but it is labelled a reference implementation without authentication.

**Evidence.**
- Docs: "The same workflow code can run locally during development, on Vercel with zero configuration, or on any infrastructure using Worlds, which are pluggable adapters that handle storage, queuing, and communication." and "For self-hosting or deploying to other cloud providers, you can use community-maintained Worlds or build your own." Set `WORKFLOW_TARGET_WORLD=@workflow/world-postgres` ([Deploying](https://workflow-sdk.dev/docs/deploying)) (docs).
- Package: [`packages/world-postgres`](https://github.com/vercel/workflow/tree/main/packages/world-postgres), `@workflow/world-postgres` 5.5.0, Apache-2.0 ([`package.json`](https://github.com/vercel/workflow/blob/main/packages/world-postgres/package.json)); `workflow` 5.8.0, Apache-2.0 ([`package.json`](https://github.com/vercel/workflow/blob/main/packages/workflow/package.json)). Repo license Apache-2.0, not archived, last push 2026-11-30 (GitHub API, before the limit). (source)
- README, first lines ([`world-postgres/README.md`](https://github.com/vercel/workflow/blob/main/packages/world-postgres/README.md)): "**This is a reference implementation.** ... It is not a managed backend: it ships **without authentication**, and it is not tuned for the performance or scale properties of one." and "for production use-cases, we highly recommend cloning this reference implementation and adapting it".
- Mechanics (same README): queue is Graphile Worker; steps run as HTTP requests to `/.well-known/workflow/v1/flow` in your app; "workflow and step handlers must continue to tolerate at-least-once execution"; crash recovery: a dead worker's job lock is released after a stale window (default 300 s, or 30 s if set), then "another process redelivers its jobs".
- The pages read state **no step duration limit** for this world and no beta/GA label. Both: not confirmed.

**Effect on the recommendation.** A Postgres-backed option exists, but it needs the app's own flow route and auth, and a step interrupted by a crash is redelivered and re-run from its start. Same conclusion as for the other engines.

---

## Item 10. Daytona and Fly

### Daytona repo license and archive status

**Result: confirmed archived; license corrected.**
- **Archived: yes.** GitHub repo page: "This repository was archived by the owner on Oct 3, 2026. It is now read-only." GitHub API (before the limit): `archived: true`, `pushed_at: 2026-07-24T07:12:07Z`.
- **License: AGPL-3.0, but GitHub shows none.** The API reports `license: null`. A `LICENSE` file is absent from `main` (raw URL returns 404 for `LICENSE`, `LICENSE.md`, `LICENSE.txt`). The README points to the file at tag `v0.190.0`, and that file is the GNU Affero General Public License, Version 3.

**Evidence.**
- [Repo page](https://github.com/daytonaio/daytona) (banner above).
- [README](https://github.com/daytonaio/daytona/blob/main/README.md): "**This repository is no longer maintained.** As of June 2026, Daytona's core development has moved to a private codebase. This repository will receive no further updates, fixes, or releases. It remains public and free to use, fork, and build on under the [LICENSE](https://github.com/daytonaio/daytona/blob/v0.190.0/LICENSE), as is and without support or warranty."
- [`LICENSE` at v0.190.0](https://github.com/daytonaio/daytona/blob/v0.190.0/LICENSE): "GNU AFFERO GENERAL PUBLIC LICENSE Version 3, 19 November 2007". (source)

**Effect on the recommendation.** Daytona is out as a self-hosted base: no maintenance, AGPL copyleft, and the live product moved to a private codebase. I did not re-read Daytona's own Persistence docs page in this pass, so the "pause keeps memory" row is still from the first pass.

### Fly Machines suspend

**Result: confirmed, now from the first-party page.** The first pass's secondary summary matches the page, with one open point.

**Evidence** ([Machine Suspend and Resume](https://fly.io/docs/reference/suspend-resume/), read in full as text):
- "Suspend uses Firecracker snapshots to capture the entire VM state: CPU registers, memory contents, open file handles."
- "A machine can use suspend if it has: ≤ 2 GB memory (For larger memory sizes, suspend is discouraged due to increased suspend times); No swap configured; No schedule configured; Been updated since June 20, 2024 20:00 UTC".
- "Snapshots aren't guaranteed to persist. Cold starts may happen if: You deploy a new version of your app ... The machine is migrated to a different host; The snapshot file is lost or corrupted ...; We perform system maintenance or updates; The machine exceeds the suspension threshold."
- "On resume, the machine thinks its network connections are still live. External systems (databases, APIs) may disagree."
- Not on this page: a statement about a crash. Suspend is a planned action (`fly machine suspend`, API `POST .../suspend`, or proxy autostop).
- The "another Fly page says 4 GB" remark in the first pass: **not re-checked**; this page says 2 GB.

**Effect on the recommendation.** None. Fly would replace OpenSandbox, and it gives no crash recovery. The row can drop "Secondary source only".

---

## Item 11. Re-read of the pages the report's claims rest on

| Tool | Verdict | One-line reason |
|---|---|---|
| Temporal | **Confirmed** | All four quotes match. |
| Restate | **Confirmed** | Both quotes match, including the discarded-result sentence. |
| DBOS | **Confirmed** | Quotes match. |
| Trigger.dev | **Confirmed** (with a clarification) | Checkpoints are for waits and subtasks; the page describes no crash recovery. |
| LangGraph | **Corrected** | Two quotes were attached to the wrong claim. |
| E2B | **Confirmed** | Memory kept on explicit pause; timings match. |
| Modal | **Corrected** | A limitation that matters for Claude was left out. |
| Cloudflare Agents | **Confirmed** | Quotes match; fiber needs hook-based resume. |

For each tool, what it persists, and whether it can resume the inside of one long call:

**Temporal** (docs, read 2026-11-30)
- Persists: Event History; activity heartbeat details. Resumes inside a call: **only if your own activity code checkpoints into heartbeat details.**
- Evidence: [Why Temporal](https://docs.temporal.io/evaluate/why-temporal): "Worker crashes, the Temporal Service hands the work to another Worker, which replays the Event History and resumes at the line where execution stopped"; "Every Workflow Execution carries a complete, durable record of what happened". [Workflow Definition](https://docs.temporal.io/workflow-definition): "A Workflow Definition must be deterministic to support replay. To handle non-deterministic operations like API calls, LLM/AI invocations ... put them in Activities. Activities execute outside the replay path and are automatically retried ..." [Activities](https://docs.temporal.io/activities): "Each attempt starts from the initial state, unless your code uses a Heartbeat detail payload for checkpointing. The last recorded Heartbeat details are made available to the Activity function on the next attempt"; "We recommend that it be idempotent".
- Effect: none. The heartbeat-detail primitive could hold a sandbox id and command id for option (a), but the factory can store those in Postgres itself.

**Restate** (docs)
- Persists: journal of actions and results. Resumes inside a call: **no.** The old attempt keeps running; its result is dropped.
- Evidence: [Key Concepts](https://docs.restate.dev/concepts/durable_execution): "Restate tracks every step of your code execution in a **journal** ... Restate records both the operation and its result. If your function crashes or fails, Restate replays the journal, skipping completed steps and resuming from exactly where it left off." [Durable Steps](https://docs.restate.dev/develop/ts/durable-steps): "If the connection between Restate and your service is lost while a `ctx.run` is still executing, Restate retries the invocation in a new attempt. The old attempt keeps running in your service until its code finishes. Its result is discarded, but its side effects still happen"; "If Restate doesn't receive new journal entries from a service for more than one minute (by default), it will automatically suspend the invocation and retry it." The same page gives `attemptCompletedSignal` to abort the old attempt.
- Effect: none.

**DBOS** (docs)
- Persists: workflow inputs and step outputs in Postgres. Resumes inside a call: **no.** A step in flight is re-run.
- Evidence: [Architecture](https://docs.dbos.dev/architecture): "Every workflow input and step output is durably stored in the system database."; "The recovered workflow executes that step normally and proceeds from there, thus **resuming from the last completed step.**"; "Steps should be **idempotent** ... If a workflow fails while executing a step, it retries the step during recovery."; "There's no separate orchestration server and no infrastructure required besides Postgres." Recovery detection: "this happens automatically at startup when DBOS scans for incomplete (PENDING) workflows" (single node).
- Effect: none.

**Trigger.dev** (docs)
- Persists: on Cloud, a CRIU process checkpoint while the task waits; cached subtask results. Resumes inside a call: **no**, and the page describes no recovery for a crash of a running task.
- Evidence: [How it works](https://trigger.dev/docs/how-it-works) (section "The Checkpoint-Resume System"): "While waiting for a subtask or during a long programmed pause (e.g., `wait.for({ minutes: 5 })`), the system uses CRIU ... to create a checkpoint of the task's entire state, including memory, CPU registers, and open file descriptors. A `wait.for()` or `wait.until()` shorter than 60 seconds doesn't checkpoint"; durable execution section: "If a failure occurs, only the failed subtask and subsequent tasks are retried." Self-host: [feature table](https://github.com/triggerdotdev/trigger.dev/blob/main/docs/self-hosting/overview.mdx) (main, read 2026-11-30): "Checkpoints | ✅ | ❌" (Cloud / Self-hosted).
- Effect: none.

**LangGraph (JS)** (docs)
- **Corrected statement.** Persists: a checkpoint of graph state per super-step, plus pending writes of nodes that finished in a super-step where another node failed. Resumes inside a call: **no.** A node is atomic: unfinished work is retried.
- What was wrong in the first pass: (1) "the interrupted node starts again from its beginning" is the page's description of answering an `interrupt()` (Command resume), not of crash recovery. For an error the page says "Continue after an error: `await graph.invoke(null, config)` ... Loads the latest checkpoint and retries unfinished work." (2) "A process crash mid-run can still lose recent checkpoints" is stated under `"sync"`, the most durable mode, not as a general rule. The mode text: `"exit"`: "intermediate state is not saved, so you cannot recover from system failures (like process crashes) mid-execution"; `"async"`: "a small risk that LangGraph does not write checkpoints if the process crashes during execution".
- Evidence: [Checkpointers](https://docs.langchain.com/oss/javascript/langgraph/checkpointers) ("Choose how to continue a thread" table; "Pending writes"; "Durability modes"); [Persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence) (Postgres: "`PostgresSaver`: PostgreSQL with async support"). Package `@langchain/langgraph-checkpoint-postgres` is named in the checkpointers page.
- Effect: none.

**E2B** (docs)
- Persists: filesystem and memory, including running processes, but **only on an explicit pause** (or auto-pause on timeout when set; the default on timeout is `kill`). Resumes inside a call: **yes, if the sandbox was paused first.** It is not crash recovery.
- Evidence: [Persistence](https://docs.e2b.dev/sandbox/persistence): "This includes not only state of the sandbox's filesystem but also the sandbox's memory. This means all running processes, loaded variables, data, etc."; "Pausing a sandbox takes approximately **4 seconds per 1 GiB of RAM**"; "Resuming a sandbox takes approximately **1 second**"; "By default, a paused sandbox is kept **indefinitely**"; "`onTimeout`/`on_timeout` defaults to `"kill"`"; "the service will be accessible again but you need to connect clients again". Repo license (Apache-2.0): from the first pass's API read; **not re-checked** (rate limit).
- Effect: none. Still "would replace OpenSandbox".

**Modal** (docs)
- **Corrected statement.** A memory snapshot keeps process state ("All running processes will still be running, in the same state as when they were snapshotted"), but the same page's limits say: "It is not possible to snapshot a Sandbox while an exec command is still running. Furthermore, any background processes launched by an exec call will not be properly restored after a snapshot." So a Claude Code process started through `exec` is **not** kept. The first pass listed the first sentence and the "exec command still running" limit but not the second sentence about background processes.
- Other limits, confirmed: memory snapshots carry an **alpha** callout; "expire 7 days after creation"; "Open TCP connections will be closed"; "Snapshotting a Sandbox will currently cause it to terminate"; restore only "on the same exact instance type"; no GPUs.
- Evidence: [Sandbox snapshots](https://modal.com/docs/guide/sandbox-snapshots) (sections "Memory Snapshots" and "Limitations").
- Effect: closes the door on Modal for this use. Resumes inside a call: **no** for exec-launched processes.

**Cloudflare Agents** (docs)
- Persists: a fiber row and `stash()` snapshots in the Durable Object's SQLite. Resumes inside a call: **no.** Your `onFiberRecovered` hook decides what to do from the last stash.
- Evidence: [Durable execution with fibers](https://developers.cloudflare.com/agents/agent-class/durable-execution/): "`runFiber()` registers a task in SQLite, keeps the agent alive during execution, lets you checkpoint intermediate state with `stash()`, and calls `onFiberRecovered()` on the next activation if the agent was evicted mid-task."; "**The original lambda is gone.** On recovery, you only have the `name` and `snapshot`."; "When eviction happens mid-work, the upstream HTTP connection (to an LLM provider, an API, a database) is severed permanently."; "`keepAlive()` reduces the chance of eviction. `runFiber()` makes eviction survivable."; "No automatic retries." The page gives no maturity label. `agents@0.34.1` and MIT: from the first pass; **not re-checked**.
- Effect: none.

---

## Statements in `durability_options.md` that should be corrected

1. **Open question 8, and the Pi section "Other facts" third bullet (L86):** replace "unverified" with the result in 8(iii): `pi-ai` accepts `sk-ant-oat` tokens only through `ANTHROPIC_OAUTH_TOKEN` (not `CLAUDE_CODE_OAUTH_TOKEN`), sends them with a spoofed `claude-cli` user agent and a "You are Claude Code" system block, and Anthropic's legal page says developers building products should use API keys. Cite `CODING_STANDARDS.md:19`.
2. **Open question 8 and Pi section L85 (adapters):** "no adapter seen" is now checked. No adapter for OpenSandbox or any external CLI agent; 0 mentions of OpenSandbox in the README and spec at 695d9f7.
3. **Open question 8, `experimental/durable` example:** it existed from 2026-10-01 to 2026-10-12 (commits `5609b0d`, deleted by `7472cda`) and is not in the tree now. It was a local TUI agent on Pi's own loop. Remove "secondary, unverified".
4. **Inngest section, "Limits" bullet (L172):** replace "gives no step duration limit" with "a step may run up to 2 hours, bounded by the function host's timeout (Inngest limits page); self-hosted limit not stated".
5. **Vercel Workflow section (L197) and open question 9:** replace "does not cover running outside Vercel (unverified)" with: `@workflow/world-postgres` 5.5.0 exists (Apache-2.0), is labelled a reference implementation without authentication, uses Graphile Worker, and is at-least-once. Step duration limit and maturity label: not stated on the pages read.
6. **Comparison table, Daytona row (L59), and L226:** license is AGPL-3.0 (file at tag `v0.190.0`; absent from `main`; GitHub API shows none); the repo was archived on 2026-10-03 and "core development has moved to a private codebase". Replace "Unverified".
7. **Comparison table, Fly row (L60), and L227:** replace "Secondary source only / secondary, unverified" with "first-party page read 2026-11-30" and cite [docs.fly.io/reference/suspend-resume](https://fly.io/docs/reference/suspend-resume/). The 4 GB remark is unchecked; the page says 2 GB.
8. **LangGraph section (L203):** do not attach "the interrupted node starts again from its beginning" to crash recovery; it describes answering an `interrupt()`. For an error the page says it "retries unfinished work". Attach "A process crash mid-run can still lose recent checkpoints" to `"sync"` mode, not to all modes.
9. **Modal bullet (L225):** add "any background processes launched by an exec call will not be properly restored after a snapshot", and "restore only on the same exact instance type". State that a Claude process started by `exec` would not be kept.
10. **Method paragraph (L7):** the claim that doc pages were read through a summarizing tool is now partly superseded. The pages named in items 8 to 11 were re-read as saved text; the rest still carry the first pass's caveat.
11. **Not changed, still open:** Daytona's Persistence page, E2B repo license and Cloudflare `agents` version were not re-read in this pass (GitHub API rate limit, or out of scope). `packages/env` (Pi's remote execution environment) was not read beyond its file list.
