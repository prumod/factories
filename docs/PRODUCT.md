# Product principles

## Product outcome

A person can route software work into a factory and receive a pull request whose implementation, verification, risk, and authority are visible.

## Who it serves

The current product serves the prumod organisation and its factories. It is operated as a hosted service for that organisation.

## Product boundaries

- Factory definitions live in target repositories.
- The dashboard registers repositories and shows runs.
- The workflow remains the primary work interface.
- Cross-factory chat is not built. If added, it is limited to simple read-only questions and quick answers.
- Multi-organisation tenancy, external self-hosting, and a general CI product are outside the current scope.

## Product decisions

- People change definitions through pull requests. Runs cannot propose definition changes yet.
- Low-risk merges may be automatic when configured CI, verification, and risk conditions pass. Today only the staging deployment does this.
- Default answers to waiting questions are accepted and not built. Configurable grace periods require a separate design decision.
- A Worker merging its own pull request with explicit, narrowly scoped authority is accepted but not built. Today the Orchestrator merges.
