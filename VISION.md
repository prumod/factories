# Vision

prumod/factories is a hosted control plane for the prumod organisation and its factories. It moves software work from an issue to a verified, risk-gated pull request while keeping authority explicit and giving people clear points of control.

The system should make factories more trustworthy, recoverable, reusable, and portable across compatible definitions.

## Scope

- One organisation, prumod, may operate many factories.
- Factory-specific behavior lives in each target repository's .prumod-factory/ definition.
- The backend and shared packages remain generic.
- Cross-factory chat for simple read-only questions and quick status requests is accepted and not built.
- External self-hosting and multi-organisation SaaS are outside the current product scope.

## Principles

- Definitions are protected. A run does not rewrite its registered definition tree. Letting a run propose a definition change in a pull request is accepted and not built.
- Workers are factory-defined roles in .prumod-factory/workers/<name>/worker.md.
- Merge authority is explicit. Today the Orchestrator merges, and Workers receive no GitHub credentials. A designated Worker that merges its own pull request with narrowly scoped credentials is an accepted direction that is not built.
- Sandboxes deny outbound network access by default. Only the core allowlist and explicitly configured hosts are reachable.
- Architectural changes are recorded in a new ADR that revises or supersedes the earlier decision.
- OFS 0.1 compatibility is layered. The factory preserves the supported OFS structure, documents Prumod extensions, and uses the Prumod Secure Defaults profile.
- User-facing behavior is verified through the actual interface and target environment before it is treated as complete.

## Direction

The factory is a workflow system first. Chat remains a small read-only convenience surface. New behavior that can affect production should pass staging acceptance first. One-way schema and data changes remain behind human approval.
