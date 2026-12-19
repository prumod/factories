# XState v6 beta assessment

Date: 2026-12-19

## Executive finding

XState v6 is a state-management and orchestration library that makes legal states and events explicit. The factory's hardest candidate is the run lifecycle, where operator actions, human waits, Orchestrator recovery and durable sandbox snapshots interact. A small pure machine models the lifecycle policy clearly and is easy to test. It does not replace the engine's transaction fences, database history, sandbox ownership or Blueprint routing.

The recommendation is to keep XState out of the production core while v6 is beta. The proof of concept is useful as a design and testing experiment. Revisit adoption after a stable release and only for a bounded workflow whose transition graph is more valuable than the additional authoring surface.

## What XState v6 does

- It represents application behavior with state machines, statecharts and actors. The explicit state model prevents contradictory combinations of independent flags and makes events meaningful only in the states that accept them. Sources: [Why state machines](https://stately.ai/docs/xstate/v6/why-state-machines), [XState package README](https://github.com/statelyai/xstate/blob/xstate%406.0.0-beta.13/packages/xstate/README.md).
- It separates pure transition calculation from effects. `initialTransition(...)` and `transition(...)` return the next snapshot and effects without starting actors, which makes guard and transition behavior directly testable. Source: [Testing XState logic](https://stately.ai/docs/xstate/v6/testing).
- v6 changes the authoring model. The package guide maps `assign(...)` to a shallow context patch returned by a transition or entry function, replaces v5 `types` declarations with `schemas`, and uses transition functions for conditions and context updates. Source: [v6 package README](https://github.com/statelyai/xstate/blob/xstate%406.0.0-beta.13/packages/xstate/README.md#xstate-v6).
- It derives TypeScript types from `schemas`, including event payloads, context, input and output. Runtime validation is an optional experimental extension. Source: [TypeScript](https://stately.ai/docs/xstate/v6/typescript), [Setup and provide](https://stately.ai/docs/xstate/v6/setup-and-provide).
- It provides actor persistence and an experimental durable host adapter. `xstate/persist` restores persisted actor snapshots. `xstate/durable` exposes checkpoint and effect hooks for a host that owns timers, retries, messaging and execution. Source: [Persist and restore actors](https://stately.ai/docs/xstate/v6/persist-and-restore-actors), [Durable execution](https://stately.ai/docs/xstate/v6/durable-execution).
- It has graph and model-based testing tools, but graph analysis does not fully understand transition functions with computed targets. Source: [Transition functions and graph analysis](https://stately.ai/docs/xstate/v6/transition-functions), [Model-based testing](https://stately.ai/docs/xstate/v6/model-based-testing).

## What problem it solves

The primary problem is implicit control flow. A set of booleans or scattered conditionals can describe impossible combinations, while a state machine makes the current state and accepted events explicit. In a backend workflow, the same idea turns action legality and recovery paths into a reviewable graph. Actors add a uniform way to coordinate asynchronous work and child lifetimes.

XState does not by itself provide our durability guarantees. The durable guide requires an adapter to journal effects, wait for events and checkpoint the whole execution. The database transaction, `state_seq` fence, sandbox snapshot lifecycle and event outbox would remain application responsibilities.

## Hardest application problem it might assist with

The run lifecycle is the strongest candidate. Its rules currently span:

- lifecycle classifications and operator capabilities in [`packages/api/run-states.js`](/mnt/nvme/.t3/worktrees/factory/t3-b5ae2f83-57d0a31e02a5bb52/packages/api/run-states.js)
- operator action guards and Continue, Stop and Cancel paths in [`apps/backend/src/engine-actions.ts`](/mnt/nvme/.t3/worktrees/factory/t3-b5ae2f83-57d0a31e02a5bb52/apps/backend/src/engine-actions.ts)
- transaction-fenced moves and wait snapshot spending in [`apps/backend/src/engine.ts`](/mnt/nvme/.t3/worktrees/factory/t3-b5ae2f83-57d0a31e02a5bb52/apps/backend/src/engine.ts)
- wait and reply data in [`apps/backend/src/waits.ts`](/mnt/nvme/.t3/worktrees/factory/t3-b5ae2f83-57d0a31e02a5bb52/apps/backend/src/waits.ts)

The POC in [`apps/backend/src/run-lifecycle-machine.ts`](/mnt/nvme/.t3/worktrees/factory/t3-b5ae2f83-57d0a31e02a5bb52/apps/backend/src/run-lifecycle-machine.ts) models only the decision surface. It covers queued, active, human wait, stopped, escalated and terminal categories. Dynamic Blueprint Stage names remain context data. It leaves Engine and Db untouched.

Observed POC behavior:

```text
RECEIVED -> START(implement) -> active(implement)
active -> WAIT(AWAIT_GATE, implement) -> waiting
waiting -> ANSWER -> active(implement)
active -> STOP -> stopped(resume=implement) -> CONTINUE -> active(implement)
active -> ESCALATE -> escalated(resume=implement) -> CONTINUE -> active(implement)
active -> COMPLETE -> done(DONE)
```

The retained tests in [`apps/backend/test/run-lifecycle-machine.test.ts`](/mnt/nvme/.t3/worktrees/factory/t3-b5ae2f83-57d0a31e02a5bb52/apps/backend/test/run-lifecycle-machine.test.ts) exercise allowed paths and forbidden events as no-ops. They use pure transitions, so no database, clock or sandbox is needed.

## Grade

Scale: 1–5, where 5 is best. For 5a, a lower amount of API nuance is better, so the score describes simplicity rather than feature count.

| Criterion | Grade | Assessment |
|---|---:|---|
| 5a API nuance | 2/5 | The narrow POC needs `setup`, `schemas`, transition functions, typed snapshots and wrappers. XState offers many more choices such as actors, invokes, actions, guards, persistence and durable adapters. The choices are powerful but increase agent and maintainer decisions. |
| 5b Type safety | 4/5 | `schemas` type the event payloads and context. Literal targets are checked. Dynamic target selection for a resumed Stage is a deliberate escape hatch, and runtime validation is separate and experimental, so this is not 5/5. |
| 5c Ease of testing | 5/5 | Pure transitions test the lifecycle without infrastructure. Forbidden events can be asserted as no-ops. Actor tests and persistence round-trips are documented when effects or restore behavior matter. |
| 5d Cyclomatic complexity | 3/5 | The graph centralizes legal event paths, reducing scattered action checks. The POC still needs branches for dynamic resume targets and duplicates the Continue rule for stopped and escalated states. It moves complexity into a declarative representation rather than eliminating it. |
| 5e Documentation quality | 4/5 | First-party v6 docs cover authoring, TypeScript, testing, persistence, durable execution and graph limitations. The docs are explicit about beta and experimental surfaces. Beta churn and some proposed graph tooling mean the guidance is not fully settled. |
| 5f Deployment changes | 5/5 for this POC | One exact backend dependency and lockfile entry are enough. No schema, database, image, environment or deployment migration is required. A production durable integration would need an adapter for checkpoints, timers, event waits and effect execution, plus rollout and recovery tests. |

## Deployment impact if adopted

This POC adds no runtime path, so production behavior and deployment remain unchanged. A future production integration would add the package to the backend image through the normal workspace install and build. It would not remove the existing database or sandbox infrastructure. The high-risk work would be semantic integration: atomically persisting XState checkpoints with run moves, preserving `state_seq` fencing, making effects idempotent through the outbox, and proving Orchestrator restart and wait snapshot behavior. Those concerns are outside this POC.

## Overall recommendation

Do not replace the Engine with XState v6 beta. Keep this POC as a concrete evaluation artifact and consider a future stable-XState slice for a bounded lifecycle policy or a new workflow where the graph itself is the main source of leverage. Require a stable release, a compatibility review of the final v5-to-v6 surface, a checkpoint adapter design and recovery benchmarks before production adoption.

## Primary-source caveat

The latest observed release is [`xstate@6.0.0-beta.13`](https://github.com/statelyai/xstate/releases/tag/xstate%406.0.0-beta.13), published 2026-12-16. The v6 docs state that APIs and behavior may change before stable release. The durable exports are marked experimental in the docs.
