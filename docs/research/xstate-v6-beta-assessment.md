# XState v6 Beta (`6.0.0-beta.15`) Assessment

## 1. What XState v6 Beta Does and the Problem It Solves

XState v6 (`xstate@6.0.0-beta.15`, released 2026-12-24, zero runtime dependencies, 7.8 MB installed) is a major redesign of XState's authoring and runtime model around **pure transition functions** and **typed state contracts**:

- **Pure inline transition functions + `enq` action queue:** Replaces v5's action creators (`assign`, `raise`, `sendTo`, `emit`, `enqueueActions`, `and`/`or`/`not`) with plain synchronous `(args, enq) => ({ target, context })` functions returning shallow context patches and queuing side effects via `enq`.
- **Typestates via state-level `schemas.context`:** `setup({ schemas, states })` narrows `context` per active state and enforces at compile time that any transition targeting a refined state supplies the required context patch. Supports `types<T>()` (compile-time only) or Standard Schema v1 libraries such as `zod` (with opt-in runtime assertions via `standardSchemaValidator()` from `xstate/validation`).
- **Choice states (`type: "choice"`):** Replaces fragile transient `always` chains with a single branching function that resolves a target in the same macrostep.
- **Durable execution & persistence primitives:** `getPersistedSnapshot()` + `restoreActor()` (`xstate/persist`), machine `version` + `machineVersions()` migrations, and an experimental `createDurable()` host adapter (`xstate/durable`) for externalized timers, journaled steps, and persisted inboxes.
- **Agent-oriented packaging:** Ships 70+ version-matched markdown docs in `node_modules/xstate/docs/` (including `agents.md` and `api-stability.json`) plus a JSON-first `xstate` CLI (`docs`, `inspect`, `validate`, `simulate`, `test`, `replay`, `diff`).

**Problem it solves:** Eliminating impossible state/field combinations and scattering of ad-hoc state cleanup rules across imperative service code, by making legal transitions, state-specific invariants, and side-effect descriptors explicit in one pure transition kernel.

## 2. Gnarliest State Problem in This Application

The gnarliest state-management surface in `prumod/factories` is the **Run Lifecycle + Wait Snapshot + Nested Scope Fix Credit + Delivery Guardrails + Operator Controls** logic split across:

- `apps/backend/src/engine.ts` (`move` L803–828, `losesFixCredit` L834–846, `onSuccess` L1120–1170, `go` L1310–1370, `enterImplement` L1402–1434, `deliver` L1440–1456, `reverifyOrEscalate` L1470–1487, `fixOrEscalate` L1492–1519, `enterWait`/`resumeWait`/`spendWaitSnapshot` L1546–1627, `escalate` L1638–1648)
- `apps/backend/src/engine-actions.ts` (`resume`/`gradedBeforePr` L282–316, `operatorMove` L325–366, `stopRun`/`cancelRun`/`restartRun`/`rewindRun`/`rerunRun` L423–530)
- `apps/backend/src/waits.ts` (`spentSnapshot`, `waitStateOf`, `askingStep`)
- `packages/api/run-states.js` (lifecycle classification flags)

Why this is the gnarliest problem:
1. **Dynamic blueprint stages + fixed core states** share one `runs.state` string column (`RECEIVED`, dynamic leaf stages & nested Scopes, `GRADE`, `OPEN_PR`, `AWAIT_GATE`, `AWAIT_ANSWER`, `STOPPED`, `ESCALATED`, `DONE`, `REJECTED`, `CANCELLED`).
2. **Cross-cutting cleanup invariants** live in `Engine.move()` as 5 conditional boolean formulas (`spentSnapshot`, `clearHandoff`, `clearScopeFeedback`, `clearWaitFeedback`, `losesFixCredit`) because nullable columns (`wait_snapshot_id`, `scope_handoff`, `feedback`, `fix_credit_scope`, `resume_state`) are not bound to specific states by the type system.
3. **Subtle state-preservation rules:**
   - `STOP` and `CONTINUE` must preserve `wait_snapshot_id` and `fix_credit_scope`; `TIMEOUT` from a wait must clear `resume_state` and spend `wait_snapshot_id`; `REWIND`/`RERUN`/`CANCEL` must reset `fix_attempts`, `fix_credit_scope`, `rework_counts` and spend `wait_snapshot_id`.
   - `fix_credit_scope` grants one free implement entry inside a credited nested Scope's subtree, clears when leaving the subtree or entering delivery, and is preserved across waits/stops/escalations.
   - `deliver()` and `gradedBeforePr()` enforce hard verification/head-binding guardrails and unaided-attachment grading before `OPEN_PR`.

## 3. Proof-of-Concept Implementation

- **`apps/backend/src/run-transition-machine.ts`** (1,086 lines): Detached, pure XState v6 transition kernel using `setup({ schemas, states })` with:
  - State-level typestates (`queued`, `stage`, `grade`, `openPr`, `waiting`, `stopped`, `escalated`, `done`, `rejected`, `cancelled`).
  - Three `type: "choice"` states (`evaluatingDelivery`, `evaluatingFix`, `evaluatingResume`) enforcing `guardrails.ts` (`fixAttemptsRemain`, `headBindingViolations`, `reworkRemains`), `fixCreditScope` lineage rules, and `gradedBeforePr`.
  - Pure effect descriptors via `enq.emit` (`discardSnapshot`, `killSandbox`, `openThread`, `recordIncident`) extracted cleanly by `stepRunTransition()`.
  - `version: "1"` snapshot persistence and rehydration via `getPersistedSnapshot()` and `restoreActor()` from `xstate/persist`.
- **`apps/backend/test/run-transition-machine.test.ts`** (288 lines, 11 unit tests): Covers pure transitions, delivery guardrails, nested Scope fix credit, wait snapshot preservation/spending/timeout, `gradedBeforePr`, `OPEN_PR` outcomes, JSON snapshot persistence round-trips, `zod@4.6.7` + `standardSchemaValidator()` runtime validation, and `getMachineSerializationDiagnostics()`.

Production behavior is unchanged: the PoC is not imported by `Engine`, `cli.ts`, or `apps/browser`.

## 4. Graded Assessment

### 5a. API Nuance — **C+ (6.5 / 10)**
*More nuance is worse; agents perform better with fewer choices.*

- **What improved over v5:** Dropping `assign`/`raise`/`sendTo`/`enqueueActions`/`and`/`or`/`not` in favor of plain `(args, enq) => ({ target, context })` removes a huge layer of v5 ceremony.
- **Where nuance remains high:**
  - `packages/core/src/index.ts` alone exports **387 symbols** (`325` public, `49` experimental, `13` internal) across **7 subpath exports** (`.`, `./fsm`, `./graph`, `./actors`, `./durable`, `./persist`, `./validation`).
  - Multiple overlapping paradigms coexist: pure `transition()` vs `createActor()` vs `createDurable()`, `types<T>()` vs Standard Schema + `standardSchemaValidator()`, `choice` states vs `always` vs inline guarding (returning `undefined` *only before calling `enq`*), `state.input` vs `context` patches vs typestates, `invoke` vs `enq.spawn` vs `enq.step`, and `createMachine` vs `setup().createMachine`.
  - Subtle API traps hit directly during this PoC:
    1. `schemas.emitted` must be a per-event record map (`{ openThread: types<...>() }`), whereas `types<Union>()` silently falls back to `AnySetupConfig` and triggers 140+ cascading type errors.
    2. `choice` states cannot call `enq` (effects must move to target `entry` hooks).
    3. Pure `transition()` action descriptors use `{ kind: "emit", event }` rather than v5's `{ type: "xstate.emit" }`.
    4. Repeating shared transitions (`STOP`, `REWIND`, `RERUN`, `CANCEL`) across sibling states is verbose unless grouped into compound states, which in turn changes snapshot `value` shapes and complicates typestate ergonomics.

### 5b. Typesafety — **B+ (8.0 / 10)**

- **Strengths:**
  - State-level `schemas.context` typestates genuinely enforce invariants at compile time under `strict: true` + `noUncheckedIndexedAccess: true` (e.g., entering `done`/`rejected`/`cancelled`/`escalated` without clearing `waitSnapshotId: null` is a compile error; `waiting` narrows `waitKind` and `askingStage`).
  - Literal target names in `on` and `choice` are checked against declared states.
  - `zod@4.6.7` works out of the box with `standardSchemaValidator()` (`xstate/validation`).
- **Weaknesses / Beta bugs hit:**
  - **TypeScript 5.6 contextual typing bug on `setup` choice states:** `setup({ states: { evaluatingDelivery: { type: "choice" } } })` types `choice` as `SetupChoiceFunction & SetupChoiceTargetArrayInputConstraint`, breaking contextual typing for `({ context }) => ...` (`Property 'children' does not exist on type '{ context: any }'`). Explicit parameter annotation `({ context }: { context: RunTransitionContext })` is required as a workaround.
  - Pure `transition()` returns `ExecutableActionObject` whose emitted event payload is untyped at the boundary, requiring a runtime type guard (`isRunTransitionEffect`) to stay free of `as` assertions.
  - Dynamic blueprint stages (`activeStage: string`) still live in `context`, so XState cannot statically verify blueprint stage names from `.prumod-factory/factory.yaml` at compile time.

### 5c. Ease of Testing — **A- (9.0 / 10)**

- **Strengths:**
  - `initialTransition()` + `transition()` test complex multi-step state invariants synchronously in **~1–5 ms per test** with zero Postgres, Docker, sandbox, or GitHub fakes.
  - Emitted effect descriptors (`enq.emit`) make side-effect verification (`discardSnapshot`, `killSandbox`, `openThread`) declarative and deterministic.
  - `getPersistedSnapshot()` + `restoreActor()` make persistence round-trip tests trivial (9 ms).
  - `SimulatedClock` and `{ simulate: true }` (`actor.simulate.childDone(...)`) cover timer and child-actor testing without real wall-clock waits.
- **Weaknesses:**
  - The advertised `xstate inspect` / `xstate simulate` / `xstate test` CLI commands **do not work on real TypeScript v6 machines** that use inline transition functions (`getMachineSerializationDiagnostics(runTransitionMachine)` reports **84 diagnostics**: `code-expression` on every handler and `omitted-value` on schemas).

### 5d. Cyclomatic Complexity — **B (7.5 / 10)**

Measured on this repo's actual code (decision points: `if`, `else if`, `?:`, `&&`, `||`, `??`, `case`, `catch`, `for`, `while`):

| Module | Lines | Approx. Cyclomatic Complexity | Notes |
| --- | ---: | ---: | --- |
| `engine.ts` (L798–1655 transition core) | 858 | **267** | Interleaves state decisions with Postgres, sandbox, GitHub, and thread I/O |
| `engine-actions.ts` | 532 | **84** | Operator action state checks + revert/sandbox orchestration |
| `run-transition-machine.ts` (PoC) | 1,086 | **94** | Pure transition decisions + typestates + effect descriptors (zero I/O) |

- **Verdict:** Extracting a pure XState transition kernel **cuts decision complexity sharply** compared to the existing imperative `engine.ts` + `engine-actions.ts` surface (94 vs. 351 combined, though the PoC omits I/O error branches that would remain in the Engine shell). However, it **increases line count** (~1,086 lines) because XState requires explicit per-state transition tables and boilerplate for shared operator events unless nested states are introduced.

### 5e. Documentation Quality — **A- (8.5 / 10)**

- **Strengths:**
  - Shipping **76 version-matched markdown docs** directly inside `node_modules/xstate/docs/`—including `agents.md`, `index.md`, `api-stability.json`, `xstate-v5-to-v6.md`, `typestates.md`, `choice-states.md`, `backend-workflows.md`, and `durable-execution.md`—is best-in-class for both humans and coding agents.
  - `bunx xstate docs --json` exposes machine-readable doc paths and per-export stability status (`public` / `experimental` / `internal`).
- **Weaknesses:**
  - Several subtle edges are under-documented or lag behind beta changes: `schemas.emitted` requiring a record map vs. union, the `kind: "emit"` shape returned by pure `transition()`, and the TS 5.6 `setup` + `choice` contextual typing caveat.
  - `xstate/durable` and `xstate/validation` are explicitly marked experimental and may change in minor releases.

### 5f. Deployment Changes Needed — **A (9.5 / 10 for pure kernel) / C (5.5 / 10 for full durable adoption)**

- **For this PoC / pure transition-kernel adoption (recommended pattern if ever adopted):**
  - **Zero infrastructure or deployment changes.** `xstate` has zero runtime dependencies, runs natively on Node 22 ESM, and adds no new containers, queues, or environment variables. `Engine.move()` continues to own Postgres transactions, `state_seq` optimistic fencing, `run_states`, and the `events` outbox.
  - Rollout would still require a staging feature flag (per `AGENTS.md`) and parity tests before replacing `Engine` decision paths.
- **For full XState persistence / `xstate/durable` adoption:**
  - **Substantial schema & deployment changes:** Postgres migration to store versioned XState snapshots alongside `runs` (while maintaining dashboard read-model columns like `state`, `resume_state`, `wait_snapshot_id` for `run-views.ts` and SQL queries), a snapshot migration registry (`machineVersions`) for every deploy that changes state shape, and a custom durable host adapter for `Engine`'s `state_seq` fencing, downtime-adjusted timeouts (`runningAgeS`), and OpenSandbox re-attach recovery.

## 5. Overall Recommendation

**Do not adopt `xstate@6.0.0-beta.15` in production yet; keep this PoC as a closed/draft reference and revisit only after XState v6 GA.**

1. **Beta instability & TS friction:** `6.0.0-beta.15` is still moving rapidly (15 betas; `xstate/durable` and `xstate/validation` remain experimental) and still has real TypeScript 5.6 type-inference sharp edges (`setup` + `choice` intersection bug, `schemas.emitted` error cascade).
2. **Core architectural mismatch with dynamic Blueprints:** The hardest part of `prumod/factories` is that stages and nested Scopes are **runtime YAML definitions** (`.prumod-factory/factory.yaml`), not a static compile-time graph. XState v6 shines on static statecharts, so dynamic stages still collapse into a single `stage` state with `activeStage: string` in `context`.
3. **A simpler, sturdier near-term win exists:** Extracting the pure decision helpers we just proved out (`deliveryProblems`, `nextCreditAfterStageMove`, `nextCreditForScopeFix`, `evaluatingFix` / `evaluatingResume` logic) as plain TypeScript pure functions returning discriminated `{ nextState, fields, effects }` objects delivers ~85% of the testability and complexity reduction with **zero new dependencies**, **zero API nuance for agents**, and **zero snapshot-migration burden**.
4. **When to revisit:** Re-evaluate XState v6 after **6.0.0 stable** if the team wants formal statechart visualization/model-based testing or introduces a complex static multi-actor protocol (e.g., sandbox lifecycle + re-attach + wait-snapshot coordination).
