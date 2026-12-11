---
status: accepted
---

# The engine decides in pure functions and executes the plan

An engine method decides a run's next move and carries it out in the same body, so an effect can run before the move that justifies it. Review found two such defects in the wait lifecycle: a wait's snapshot deleted before its fenced move, and a decline note cleared before the Stage succeeded. We write the decisions as pure functions that take the run and the Blueprint and return a plan: the move, the fields it writes, and the effects to run once it commits. The Engine runs the plan in one fixed order, and each rule about ordering lives there once.

The first slice is the wait lifecycle: entering a wait, approving, declining, answering, timing out and delivering. It lives in a `waits/` folder with its own `Run` type, mapped from the stored row by the repository. The rest of the Engine moves over when a feature next changes it, never in one refactor.

The engine takes the Stage Worker's route in `v1alpha2`. In Open Factory Spec 0.1, the engine takes the Foreman's Transition choice and makes the Move. [ADR 0006](0006-the-foreman-picks-root-transitions.md)

## Considered options

- **The whole Engine at once.** Rejected: `engine.ts` is 1,282 lines, and one refactor would hide behavior changes in a very large diff.
- **Folders and naming only.** Rejected: it leaves decision and effect interleaved, which is where the defects came from.
- **No domain layer.** Rejected for the same reason.

## Consequences

- A test of a decision needs no database, clock or sandbox.
- A plan adds a step between deciding and doing.
- Two `Run` types exist until the migration ends: the stored row and the domain type.

Not decided here: how `Db` is split, whether `event-id.ts` gives way to a package, and which interface each unit declares for its dependencies.
