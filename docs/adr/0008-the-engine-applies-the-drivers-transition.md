---
status: accepted
---

# The engine applies the Scope driver's Transition

The Foreman drives the root Scope. Each nested Scope has its own driver. After a Stage finishes, the driver gets the Stage outputs and Gate replies and evaluates the declared conditions in order. A single unconditional Transition moves directly. The Orchestrator checkpoints the driver's session and restores it in a fresh sandbox when the driver next works. An inline Stage uses that session. A Stage assigned to a different Worker runs in a child session and returns its outputs.

The engine validates the named target against the Stage's declared Transitions and resolves it within the current Scope. An undeclared choice escalates. Sibling Stages named `escalated` or `rejected` take precedence over the corresponding run outcomes. A nested Scope's `end` returns its outputs to the parent driver. At the root, `end` passes through delivery guardrails, including a passing Verify verdict bound to the current head. Rework and fix limits still apply to the engine's Move.

The routing Step shares the preceding Stage's state sequence. The engine can recover the completed Stage and the driver's choice after a restart. The driver's choice supplies the target and reason, while the engine owns the Move and its effects under [ADR 0003](0003-the-engine-decides-in-pure-functions.md).

[Root Transition decision](0006-the-foreman-picks-root-transitions.md) · [Scope and session decisions](https://github.com/prumod/factories/issues/326#issue-6933975990)
