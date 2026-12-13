---
status: accepted
---

# The Foreman picks Transitions in the root Scope

[ADR 0007](0007-open-factory-spec-with-factory-extensions.md), [ADR 0008](0008-the-engine-applies-the-drivers-transition.md) and [#342](https://github.com/prumod/factories/issues/342) supersede this decision.

In an Open Factory Spec 0.1 Blueprint, the Foreman owns routing at the root Scope. When a Stage finishes, the Foreman resumes its durable session, reads the Stage outputs, and evaluates the declared `when` conditions in order. A conditional start also uses a Foreman Step while the run is queued. A Stage with a single unconditional Transition moves directly, saving a sandbox and agent turn for a choice already made by the definition. [ADR 0005](0005-an-orchestrator-restart-keeps-the-sandbox.md)

The engine validates the named Transition and makes the Move. An undeclared choice escalates. The names `escalated` and `rejected` lead to sibling Stages when present and otherwise end the run with the Foreman's reason. In 0.1 the definition owns the triage waits: a Gate or a conditional Transition on the triage Stage stops the run for `needs_info`, and a triage `reject` is only an output the Foreman reads. The engine's failed-implement handling still takes precedence over routing. A v1alpha2 Blueprint keeps its core triage and plan waits until [#342](https://github.com/prumod/factories/issues/342). The `end` Transition still requires a passing verify verdict on the run's head commit, and every hard guardrail still applies. [ADR 0003](0003-the-engine-decides-in-pure-functions.md)

A Foreman routing Step shares the finished Stage's state sequence, so an Orchestrator restart can pick up the choice from the completed Stage. Each choice attempt has its own clock and uses the timeout configured for the current state. A timeout escalates with a reason naming the Foreman's choice. A missing or malformed result uses the Step retry limit. Questions belong inside a Stage. A Question during a choice escalates immediately with that reason. [OFS 0.1 adoption plan](https://github.com/prumod/factories/issues/326#issue-6933975990)

A return to a Stage the run has already reached uses its `rework_limit` or the factory's `max_fix_attempts` when the Stage omits a limit. Escalation names the Stage whose limit was reached. A plan's approval is a declared Gate on the plan Stage, and the plan is saved with the Transition the Foreman took. Run records name the Foreman as the Worker on each routing Step.
