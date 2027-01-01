# Formal semantics of Blueprint routing

This document specifies one observable contract of the Open Factory Spec 0.1 Engine: how a finished Stage's route choice becomes the run's next observation. It states the contract, proves what can be proved by hand, checks the rest by bounded exhaustive testing against the production code, and lists what neither reaches.

- Reference model: [`apps/backend/src/transition-semantics.ts`](../apps/backend/src/transition-semantics.ts). Nothing in the core imports it.
- Production code under test: `selectRoute`, `nextOf` and `ofsTarget` in [`blueprint.ts`](../apps/backend/src/blueprint.ts), `deliveryDecision` in [`guardrails.ts`](../apps/backend/src/guardrails.ts), and the terminal branch of `Engine.go` and `Engine.deliver` in [`engine.ts`](../apps/backend/src/engine.ts).
- Conformance tests and experiments: [`apps/backend/test/formal-semantics.test.ts`](../apps/backend/test/formal-semantics.test.ts).
- Decisions it rests on: [ADR 0003](adr/0003-the-engine-decides-in-pure-functions.md), [ADR 0006](adr/0006-the-foreman-picks-root-transitions.md), [ADR 0008](adr/0008-the-engine-applies-the-drivers-transition.md).

## 1. Scope

The model covers route selection, Scope-local target resolution, sibling precedence over the `escalated` and `rejected` outcomes, nested `end`, root merge actions, and the delivery guardrail with its Grading branch.

The model excludes the sandbox, the Harness, Postgres fencing, human waits, GitHub effects, fix attempts, fix credit, rework limits, operator controls and scheduling. These are effects or counters around the relation. [Section 24](#gaps) lists them as open obligations.

## 2. Definitions

A **definition** is `D = (S, parent, R, M)`.

- `S` is the finite set of leaf Stage names. Names are unique across the Blueprint (`ofs-definition.ts` rejects a repeat).
- `parent : S → S ∪ {root}` places each Stage in a Scope.
- `R(s)` is the ordered list of targets that Stage `s` declares.
- `M` is the set of root merge actions. `M` is disjoint from `S` and from `{end, rejected, escalated}`; the loader enforces both.

A **choice** `x` is any JSON value the Worker returned, including absent.

The **routing state** is `q = (s, head, base, verdict, unaided)`. `verdict` is absent or a pair `(v, c)` of a verdict name and a commit. `unaided` says whether the run holds an unaided attachment.

An **observation** is one of the following.

```text
O ::= stage(s')                     the run moves to sibling Stage s'
    | scopeReturn(p)                nested end: control returns to Scope p's driver
    | terminal(ESCALATED | REJECTED)
    | deliver(OPEN_PR | GRADE, mergeAction | none)
    | error(text)                   the Engine escalates with this text
```

The error text is part of the observation, because the operator reads it on the run.

## 3. The relation

### Selection

`select(s, x)` applies the first rule that matches.

1. `R(s) = []` gives an error.
2. `x` absent or null and `|R(s)| = 1` gives the only route.
3. `x` absent or null and `|R(s)| > 1` gives an error. The Engine never guesses.
4. `x` a string equal to some target in `R(s)` gives the first such route.
5. Anything else gives an error.

### Resolution

`resolve(p, a)` resolves target `a` in Scope `p`, again by first match.

| Condition | Result |
| --- | --- |
| `p = root` and `a ∈ M` | `merge` |
| `a = end` | `done` |
| `a ∈ S` and `parent(a) = p` | `stage(a)` |
| `a ∈ {escalated, rejected}` | that outcome |
| otherwise | error |

A sibling Stage named `escalated` or `rejected` therefore takes the route. The schema reserves `start`, `end` and `foreman`, so no Stage shadows `end`.

### Delivery

Let `SHA` be the set of 40-character lowercase hexadecimal strings.

```text
deliverable(q) ⇔ head ≠ null ∧ head ≠ base ∧ head ∈ SHA ∧ v = pass ∧ c = head
```

`base` may be absent. When it is, the comparison `head ≠ base` holds trivially. [Section 11](#11-weakest-assumptions) discusses this case.

### Step

```text
step(D, q, x) =
  let r = select(s, x), t = resolve(parent(s), r)
  t = stage(s')                            → stage(s')
  t = rejected                             → terminal(REJECTED)
  t = escalated                            → terminal(ESCALATED)
  t ∈ {done, merge}, parent(s) ≠ root       → scopeReturn(parent(s))
  t ∈ {done, merge}, parent(s) = root       → if deliverable(q)
                                               then deliver(unaided ? GRADE : OPEN_PR, t = merge ? r : none)
                                               else terminal(ESCALATED)
  error at any point                        → error(text)
```

`t = merge` cannot occur in a nested Scope, because resolution checks `p = root` first. A merge route is gated by the delivery guardrail exactly like `end`. The first draft of this model let merge bypass the guardrail; [Section 9](#9-cegar-the-refinements-this-model-needed) records that refinement.

## 4. Assumptions

- **A1.** The definition passed `scripts/validate.sh`: names are unique, `M` is disjoint as stated, and the containment relation is a forest.
- **A2.** Names compare as exact strings.
- **A3.** Route order is the declaration order and does not change during a run.
- **A4.** `head`, `base` and `verdict` do not change during one step. The Engine reads one run row and fences the move on `state_seq`.
- **A5.** A stored verdict of `pass` already accounts for the tamper check and the test command. The verify step downgrades to `fail` in [`steps.ts`](../apps/backend/src/steps.ts) before it records the verdict.
- **A6.** Reachable runs satisfy `head ≠ null ⇒ base ≠ null`. Evidence: [`steps.ts:628`](../apps/backend/src/steps.ts) writes `base_sha` in the same update as the first `head_sha`. This is an assumption, not a proved invariant.

## 5. Formal statements and proofs

**Lemma 1 (determinism).** For fixed `D`, `q` and `x`, `step` yields exactly one observation.
*Proof.* Each of selection, resolution and the step case split is a first-match rule over decidable predicates with a final catch-all. ∎

**Lemma 2 (frame).** `step(D, q, x)` reads `R(s)` for the current Stage only. It reads `parent(·)` and membership in `S` and `M` for other Stages, never their routes.
*Proof.* By inspection of `select`, `resolve` and `step`. The same holds for `selectRoute` and `nextOf`: `selectRoute` receives one Stage; `nextOf` calls `bp.mergeActions.has` and `stages.get(target)?.parent`. ∎

Lemma 2 justifies holding every other Stage's routes empty in the bounded enumeration.

**Lemma 3 (Scope locality).** `step = stage(s')` implies `parent(s') = parent(s)`.
*Proof.* The only rule producing `stage(a)` requires `parent(a) = p = parent(s)`. ∎

**Lemma 4 (delivery safety).** `step = deliver(…)` implies `head ∈ SHA`, `head ≠ base` and a `pass` verdict on exactly `head`.
*Proof.* The only `deliver` case is guarded by `deliverable(q)`, which is that conjunction. ∎

**Lemma 5 (no guessing).** `|R(s)| > 1` and `x` absent imply `step = error`.
*Proof.* Selection rule 3. ∎

**Theorem 1 (conformance, bounded).** On the domain in [Section 17](#17-experiments), the composition `selectRoute ; nextOf` equals `select ; resolve`, including error text. `deliveryDecision(q) = deliver` holds exactly when `deliverable(q)`.
*Evidence.* Exhaustive check: 101,574 routing cases and 840 delivery cases, zero mismatches. This is a finite check, not a proof for all definitions.

**Theorem 2 (conformance beyond the bound).** Theorem 1 extends to every definition and every pair of SHA values.
*Argument.* For routing, Lemma 2 reduces any definition to the current Stage, its route list and the parent and kind of each target. A route outside a pair `{first match, rest}` cannot change the result, because selection stops at the first match. Every target falls into one of the classes the domain enumerates: sibling, non-sibling Stage, nested Stage, `end`, an outcome with or without a same-named sibling, a merge action, and undeclared. Every choice falls into one of: absent, null, a declared string, an undeclared string, and a non-string. For delivery, the predicate uses only equality among `head`, `base` and `c`, membership of `head` in `SHA`, and equality of `v` with `pass`. That is data independence in Wolper's sense. Two distinct valid SHAs, one invalid string and null realize every equality pattern and every membership value. The class argument is a hand proof. No proof assistant has checked it.

## 6. State minimization

Two states are observationally equivalent, `q₁ ≈ q₂`, when `step(D, q₁, x) = step(D, q₂, x)` for every `x`.

**Theorem 3.** The quotient of the run state under `≈` is `(s, deliverable(q), unaided)`. In other words, a Stage index plus two bits.
*Proof.* `step` reads `head`, `base` and `verdict` only through `deliverable`, so states that agree on the triple agree on every step. Conversely, every component is observable. Two distinct Stages differ on error text, because the text names the Stage. Choose a non-string `x`. The bit `deliverable` separates `deliver` from `terminal(ESCALATED)` at a root Stage that declares `end`. The bit `unaided` separates `GRADE` from `OPEN_PR`. ∎

The step observation names the next Stage, so the equivalence is closed under steps and is a bisimulation. If the error text were dropped from the observation, Stages with the same `(parent, R)` would merge. That partition is the coarsest one Hopcroft's algorithm computes.

**Redundancy measured.** The stored `runs` row carries about forty columns. The routing contract observes six of them (`state`, `head_sha`, `base_sha`, `verdict.verdict`, `verdict.commit_sha`, and the attachment kind), and compresses those six to two bits plus the Stage.

## 7. Expressiveness limits

The contract cannot express these properties, because each depends on state that the quotient drops.

| Property | Missing state | Kind of limit |
| --- | --- | --- |
| Cycles end | rework counts, fix attempts | abstraction |
| Exactly-once GitHub effects | outbox and delivery records | abstraction |
| Atomic move plus effect | transaction boundaries | abstraction |
| Fairness and latency | queue and clock | abstraction |
| Redaction before persistence | stored free text | abstraction |
| Agreement between a route's `when` text and the choice | model judgment | not expressible: the contract treats the choice as an uninterpreted input |

The last row is a limit of every implementation, not of this model: no deterministic check can tell whether a Worker's choice matches its prose condition.

## 8. Representations

- **Operational:** `applySemanticRoute` executes one step, and `runSemanticTrace` executes a finite trace.
- **Denotational:** a Stage denotes a total function `Choice → O`. A definition denotes the partial map `Choice* → O` that folds `step` over a trace and stops at the first non-`stage` observation.
- **Algebraic:** traces form the free monoid `Choice*`. `runSemanticTrace` is a monoid action on `S ⊎ O_final`, and every final observation is a fixed point of every choice. That gives terminal absorption: `run(t · u) = run(t)` whenever `run(t)` is final.
- **Transition system:** `(S ⊎ O_final, Choice, →)` is a deterministic labelled transition system. Final observations have no successors.

## 9. CEGAR: the refinements this model needed

The model started as an abstraction, and comparing it against the production code produced concrete counterexamples. Each was refined minimally.

| Draft model | Concrete counterexample from production | Refinement |
| --- | --- | --- |
| merge returned `MERGE` directly | `Engine.go` sends merge to `deliver`, which escalates without a passing verdict on the head | merge goes through `deliverable` |
| a `changed` flag gated delivery | no such run field exists. Production tests `head ≠ null ∧ head ≠ base` | flag removed, predicate copied |
| `base = null` escalated | production delivers when `base` is absent and the other conjuncts hold | model follows production, A6 records the gap |
| no SHA format check | `headBindingViolations` rejects a malformed head | `head ∈ SHA` added |
| root `end` always opened a PR | `deliver` moves to Grading when an unaided attachment exists | `unaided` bit added |

After these refinements, the bounded check finds no further counterexample. The test also mutates both sides:

- dropping head binding from the model or from `deliveryDecision` fails the conformance test, and dropping it from `deliveryDecision` also fails H3
- dropping `head ≠ base` fails the conformance test
- letting merge actions resolve in nested Scopes fails the conformance test
- letting a missing choice take the first route fails the conformance test and the no-guessing law

## 10. Algebraic laws

Each law is checked over the bounded domain in the test file.

| Law | Statement | Use |
| --- | --- | --- |
| Determinism | Lemma 1 | the dashboard can replay a route from the stored choice |
| Singleton identity | `\|R(s)\| = 1 ⇒ select(s, absent) = select(s, R(s)[0])` | justifies skipping a driver turn (ADR 0006) |
| No guessing | Lemma 5 | |
| Scope locality | Lemma 3 | |
| Delivery gating | with no verdict, no case delivers | every path to `OPEN_PR` passes the guardrail |
| Terminal absorption | `run(t · u) = run(t)` for final `run(t)` | the trace interpreter can stop early |

## 11. Weakest assumptions

| Guarantee | Weakest assumption that restores it | Status |
| --- | --- | --- |
| Deterministic choice | A2 and A3 | enforced by code |
| No Scope leakage | unique names (A1) | the loader enforces it |
| Sibling precedence is unambiguous | `M ∩ S = ∅` | the loader enforces it |
| A delivered change differs from its base | A6 | **assumed**, evidenced by `steps.ts:628` |
| Pass means tamper-clean | A5 | enforced in the verify step |
| One committed move per step | the `state_seq` fence (A4) | outside this model |

A6 is the weakest assumption under which Lemma 4's `head ≠ base` clause means "the change is not empty". **Minimal violation:** a run row with `head_sha = H`, `base_sha = NULL`, and a `pass` verdict on `H` is delivered, even when `H` is in fact the base commit. If A6 holds on every write path, the scenario is unreachable. Closing the gap would take either a database `CHECK (head_sha IS NULL OR base_sha IS NOT NULL)` or a `base ≠ null` conjunct in `deliveryDecision`. Both change production behavior, so this audit only reports the gap.

## 12. Hyperproperties

**Noninterference (H2).** Two runs that agree on `(s, head, base, verdict.v, verdict.c, unaided)` receive the same observation, whatever their other fields hold. The test self-composes `deliveryDecision` across every delivery case. The two copies differ in `state`, `fix_attempts`, `feedback`, `issue_ref`, `tamper_check` and `summary`, and the decisions match. For routing, the property holds by signature: `selectRoute` and `nextOf` receive no run at all.

This is noninterference of unobserved state into routing. It says nothing about confidentiality of prompts, logs or sandboxes. Those need their own self-composition against the redactor and network policy.

## 13. Termination

One step terminates. Selection scans at most `k = |R(s)|` routes, and resolution performs at most two map lookups.

A trace need not terminate. In the pure relation, `implement → implement` repeated forever is a valid infinite trace. Production bounds cycles with Stage rework limits and `max_fix_attempts`.

**Conjecture (H6), not proved here.** Order the following tuple lexicographically:

1. the sum of remaining rework budgets
2. the remaining fix attempts
3. the number of Stages not yet entered in the current Scope visit

Every move of the full Engine decreases this tuple, or else the move escalates. Proving H6 requires the counters this model omits, and the fix-credit rule in `Engine.go` complicates the argument.

## 14. Complexity bounds

**Machine model.** A word-RAM with `w = Θ(log N)` bits, where `N = |S| + Σ|R(s)| + |M|`. Names are interned to word-sized indices at load time, so a comparison costs `O(1)`.

**Upper bounds of the implementation.**

- **One step:** `O(k)` time, where `k = |R(s)|` (linear scan). Resolution costs `O(1)` expected (hash maps).
- **Space:** `O(N)` for the definition and `O(1)` auxiliary space per step.
- **A trace of length `L`:** `O(L · k_max)` time.

**Lower bound.** Assume duplicates are allowed, the first match wins, and there is no preprocessing. Then any algorithm needs `Ω(k)` comparisons in the worst case. *Adversary argument:* until every route has been examined, an unexamined route might be the first match or might hold the only matching target.

The bound drops to `O(1)` expected per step with a hash index from target to first route, built in `O(N)` at load time. For realistic `k ≤ 5`, the scan costs less in practice than building the index.

**State lower bound.** By Theorem 3, the run needs `⌈log₂|S|⌉ + 2` bits of routing state, and no encoding can use fewer. The production row is far above that bound, because it serves the other contracts in [Section 7](#7-expressiveness-limits).

## 15. Rewriting and canonical forms

The single optimization rule is singleton elision: `|R(s)| = 1 ∧ x = absent ⇒ select = R(s)[0]`. The rule terminates, because it fires once and produces a route. It is confluent, because no other rule applies to that input. It is sound by the singleton identity law.

No rule may reorder routes. With duplicate targets, order decides which route's `when` text becomes the escalation reason in `Engine.go`.

**Canonical form of a route list.** Remove later duplicates of each target. The result is unique and observationally equivalent on targets. It is not equivalent on `when` text, so it is canonical only for the routing observation, not for the escalation reason.

## 16. Fixed points

Routing needs no fixed-point computation: each step is one function application. Reachability analysis needs one. `checkScope` in `ofs-definition.ts` computes the least fixed point of `X ↦ start ∪ succ(X)` over the finite powerset lattice of a Scope's Stages, by Kleene iteration, and fails when `end` is not reached. The lattice has finite height, so the iteration converges in at most `|S|` rounds and needs no widening.

## 17. Experiments

### Domain

**Routing**

- **Structures.** 27 containment structures over Stage `a` and the optional Stages `b`, `rejected` and `escalated`. Each optional Stage is absent, at the root, or inside `a`.
- **Route lists.** For the current Stage, every ordered route list of length at most 2, duplicates included, over 7 targets: `a`, `b`, `end`, `escalated`, `rejected`, merge action `m`, and undeclared `zz`. That gives 57 lists.
- **Merge actions.** With and without `m`.
- **Choices.** 11: absent, null, the seven targets, `1`, and `{}`.

**Delivery**

- **Head:** 4 values.
- **Base:** 5 values, including absent.
- **Verdict:** 21 values, including none, plus the 4 verdict names times 5 commit values.
- **Unaided:** 2 values.

### Hypotheses

Each hypothesis is falsifiable by one concrete case, and that case appears in the failing assertion's label.

- **H1.** Production routing equals the model on the domain, error text included. *Passes.*
- **H2.** Unobserved fields do not affect delivery. *Passes.*
- **H3.** Production delivers only with a change and a `pass` verdict on exactly the head. *Passes.*
- **H4.** Scope locality, no guessing, singleton identity and terminal absorption hold in the model. *Passes.*
- **H5.** Each competing model is refuted by some case in the domain. *Passes.* The competing models are:
  - "a missing choice takes the first route"
  - "outcomes beat same-named siblings"
  - "a target resolves to any Stage of the Blueprint"
  - "merge actions resolve in nested Scopes"
  - "any passing verdict delivers"
- **H6.** The termination ranking function exists. *Untested.*

### Reproduce

Run this from the repository root. It needs no database.

```sh
cd apps/backend && npx vitest run test/formal-semantics.test.ts
```

The run has 14 tests and takes about 4 seconds.

## 18. Compilation obligations

The model is the IR. Lowering it to the Engine must preserve the following, each tied to its enforcement:

1. Selection, including the error text. Enforced by `selectRoute` and checked by H1.
2. Resolution order: merge, then `end`, then sibling, then outcome. Enforced by `nextOf` and `ofsTarget` and checked by H1.
3. Nested `end` and merge become `scopeReturn`. Enforced by `Engine.go`. This is **not** covered by the pure tests; it is covered by the Postgres tests in `engine-db.test.ts`.
4. The delivery guardrail. Enforced by `deliveryDecision` and checked by H1 and H3. Its use in `Engine.deliver` is covered by the Postgres tests, including "no change to deliver".
5. The Grading branch. Enforced by `Engine.deliver`. Covered by the Postgres tests only.

This change extracted `deliveryDecision` from `Engine.deliver` so that obligation 4 is tested against production code rather than a copy. The refactor preserves behavior: both escalation messages are unchanged. ADR 0003 asks for exactly this split when a feature next touches the code.

## 19. Incrementality

A definition edit that changes `R(s)` changes the step function of `s` only (Lemma 2). Resolution from other Stages can change only if the edit adds, removes or moves a Stage. Recheck after an edit as follows:

- **A changed route list:** recheck `s`'s targets in `O(|R(s)|)`, then rerun the reachability fixed point for that one Scope in `O(|S_p| + |R_p|)`.
- **An added, removed or moved Stage:** recheck the old Scope and the new Scope.

Incremental checking beats full recomputation whenever an edit touches fewer Scopes than the definition has. The loader reloads the whole definition today; at current definition sizes, full reload is cheaper than maintaining the caches.

## 20. Scheduling

The pure relation has no scheduler, so it can neither prove nor refute fairness, starvation, latency or throughput. **Known incompatibility:** with a finite worker pool and no bound on step duration, weak fairness and bounded latency cannot both hold. *Minimal counterexample:* one step that never finishes holds the only worker while a second run waits forever. Production limits step time, so both properties become satisfiable. Proving them needs a model of the queue, the clock and the heartbeat. Neither this model nor any test here provides one.

## 21. Proof cost and proof-carrying architecture

| Approach | Implementation cost | Proof cost | What it guarantees |
| --- | --- | --- | --- |
| This model and bounded tests | about 130 lines of model, 370 of tests | hand proofs in Section 5, about 4 s of CI | the routing and delivery contract |
| Machine-checked proof (Lean, Coq) | the same model | ports of the model and of Theorem 2, plus a link to TypeScript that no tool here provides | the same contract, with stronger assurance |
| TLA+ or TLA-ts model of `Engine.go` | a new spec | state explosion from counters and the database | could reach H6 and race conditions |

The guarantees can be enforced statically or at runtime:

- **Statically enforced:** the loader's checks of uniqueness, disjoint merge actions, reachability and reserved names.
- **Runtime-enforced:** selection errors, the delivery guardrail, and the `state_seq` fence.

Theorem 2 is the certificate that makes the bounded runtime test stand for all definitions.

No TLA or model checker ran in this audit. Sibling audits in this repository found that TLA-ts cannot follow the Engine's async database code. The bounded test here reaches only the pure functions.

## 22. Representation independence

Any change to `selectRoute`, `nextOf`, `ofsTarget` or `deliveryDecision` preserves the contract when `formal-semantics.test.ts` still passes. That covers, for example:

- a hash index for selection
- interned names
- reordering the checks inside `deliveryDecision`
- a different `Next` encoding with the same JSON

The verifiable class is every implementation that is extensionally equal on the bounded domain and satisfies Lemma 2 (frame), because Theorem 2 lifts the result to all definitions. A change that reads another Stage's routes breaks Lemma 2, and the bound no longer covers it.

## 23. Prior work and citations

No novelty is claimed. The techniques are standard.

- J. Hopcroft, "An n log n algorithm for minimizing states in a finite automaton", in *Theory of Machines and Computations*, Academic Press, 1971, pp. 189–196. (No DOI.)
- D. Park, "Concurrency and automata on infinite sequences", *GI-TCS* 1981 (bisimulation); R. Milner, *Communication and Concurrency*, Prentice Hall, 1989.
- P. Cousot and R. Cousot, "Abstract interpretation", *POPL* 1977. [doi:10.1145/512950.512973](https://doi.org/10.1145/512950.512973)
- A. Tarski, "A lattice-theoretical fixpoint theorem and its applications", *Pacific J. Math.* 5(2), 1955. [doi:10.2140/pjm.1955.5.285](https://doi.org/10.2140/pjm.1955.5.285)
- M. Newman, "On theories with a combinatorial definition of 'equivalence'", *Annals of Mathematics* 43(2), 1942. [doi:10.2307/1968867](https://doi.org/10.2307/1968867)
- B. Alpern and F. Schneider, "Defining liveness", *Information Processing Letters* 21(4), 1985. [doi:10.1016/0020-0190(85)90056-0](<https://doi.org/10.1016/0020-0190(85)90056-0>)
- P. Wolper, "Expressing interesting properties of programs in propositional temporal logic", *POPL* 1986 (data independence). [doi:10.1145/512644.512661](https://doi.org/10.1145/512644.512661)
- E. Clarke, O. Grumberg, S. Jha, Y. Lu and H. Veith, "Counterexample-guided abstraction refinement", *CAV* 2000. [doi:10.1007/10722167_15](https://doi.org/10.1007/10722167_15)
- M. Abadi and L. Lamport, "The existence of refinement mappings", *TCS* 82(2), 1991. [doi:10.1016/0304-3975(91)90224-P](<https://doi.org/10.1016/0304-3975(91)90224-P>)
- G. Barthe, P. D'Argenio and T. Rezk, "Secure information flow by self-composition", *CSFW* 2004. [doi:10.1109/CSFW.2004.1310735](https://doi.org/10.1109/CSFW.2004.1310735)
- M. Clarkson and F. Schneider, "Hyperproperties", *J. Computer Security* 18(6), 2010. [doi:10.3233/JCS-2009-0393](https://doi.org/10.3233/JCS-2009-0393)
- D. Jackson, *Software Abstractions*, MIT Press, 2006 (the small-scope hypothesis that motivates bounded exhaustive checking).

## 24. Refinement

The refinement mapping, in the sense of Abadi and Lamport, maps a stored run and the loaded definition to the model state `(stage(run.state), head_sha, base_sha, verdict.verdict, verdict.commit_sha, any unaided attachment)`.

Under that mapping, the pure part of each Engine step refines `step`:

- Routing: Theorem 1 checks it on the bounded domain, and Theorem 2 extends it to all definitions.
- The terminal branch of `Engine.go`: the refinement holds by inspection, and the Postgres tests cover it.

## Gaps

These are the precise items this audit did not establish.

1. **The terminal branch of `Engine.go`** (rejected, escalated, scopeReturn, deliver) is checked by inspection and by the existing Postgres tests. No exhaustive test compares it with the model, because it runs with effects.
2. **A6** (`head ≠ null ⇒ base ≠ null`) is assumed. Proving it needs an audit of every write path or a database constraint.
3. **H6 (termination)** is a conjecture. Fix attempts, fix credit and rework limits are outside the model.
4. **Atomicity and exactly-once effects** across Postgres and GitHub are outside the model. Races between a late Step completion and an operator Stop were fixed separately in prumod/factories#459, and this audit did not re-examine them.
5. **Scheduling, fairness and latency** have no model.
6. **No machine-checked proof** exists. Theorem 2 and Lemmas 1 to 5 are hand proofs. Theorem 1 is a finite exhaustive check.
7. **Redaction and secret noninterference** are not addressed.
