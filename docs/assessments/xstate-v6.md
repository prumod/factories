# XState v6 beta assessment

## Scope

The proof of concept targets the operator lifecycle around `STOPPED`, `ESCALATED`, waits, and cancellation. The current implementation spreads those rules across `engine.ts`, `engine-actions.ts`, `waits.ts`, and `packages/api/run-states.js`. The database remains authoritative, so this experiment models decisions only.

The proof of concept is [xstate-v6-poc.ts](../../apps/backend/src/xstate-v6-poc.ts). Its tests are [xstate-v6-poc.test.ts](../../apps/backend/test/xstate-v6-poc.test.ts).

## Findings

XState v6 beta 6.0.0-beta.15 provides a pure finite-state-machine API through `xstate/fsm`. The transition function returns a new snapshot and an empty effects list. Typed event payloads can be declared with `setup` and `types`. The beta removes v5's `assign` helper. A transition returns a shallow context patch instead. These details are documented in the package's [agent guide](https://github.com/statelyai/xstate/blob/next/docs/agents.md), [FSM guide](https://github.com/statelyai/xstate/blob/next/docs/fsm.md), and [README](https://github.com/statelyai/xstate/tree/v6).

The POC makes stale operator events no-ops when their `stateSeq` does not match. It records the previous run state as `resumeState` when stopping, and clears that target when continuing or answering. These are the rules currently enforced by the engine's operator actions and wait handling.

## Grade

| Criterion | Grade | Evidence |
| --- | --- | --- |
| API nuance | C | The compact FSM surface is small, but v6 beta changes familiar v5 APIs and the production integration would need an effect bridge for database and sandbox work. |
| Type safety | B | Event payloads and transition targets are checked by TypeScript in the POC. `types` is type-only unless a runtime schema is supplied. |
| Testability | A | Pure transitions are deterministic and require no database, clock, sandbox, or network. |
| Cyclomatic complexity | B | Illegal events become absent transitions, but dynamic Blueprint Stage names and transactional effects cannot be represented by this finite table alone. |
| Documentation | B | The beta includes an agent guide, migration material, and FSM documentation. The API is explicitly beta and differs from v5. |
| Deployment impact | C | Adding XState is a small dependency change. A production migration would also require pinning the beta, deciding how effects are bridged, and validating persistence and restart behavior. |

## Recommendation

Keep the current pure decision and plan boundary from ADR 0003. Use XState v6 only for a narrowly bounded lifecycle module after an effect-bridge design proves that fenced database moves and snapshot cleanup keep their ordering. Do not replace the full engine with a machine from this proof of concept. The beta API and dynamic Blueprint graph make a broad migration higher risk than its immediate reduction in branching logic.

## Verification

The focused POC test passed with 2 tests. The full `bun run check` passed with 98 test files and 2,467 tests. That check does not run the dashboard Playwright E2E suite, so E2E behavior remains unverified.
