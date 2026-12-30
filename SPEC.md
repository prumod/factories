# Factory specification

This document defines the observable obligations of a conforming prumod/factories deployment. The repository's implementation and tests are the reference implementation. Architectural rationale belongs in docs/adr/.

## Conformance levels

A definition or deployment may claim each level independently.

- Parseable means the files can be read as YAML, Markdown frontmatter, and supported factory files.
- Schema-valid means the definition validates against the pinned OFS 0.1 schemas and the factory overlay.
- Structurally compatible means supported OFS 0.1 definitions retain their supported directory layout and field shapes.
- Runtime-compatible means supported fields have the same observable execution meaning.
- Secure-defaults compatible means the definition uses Prumod's deny-by-default sandbox network policy and documented extensions.
- Operationally verified means the deployment passed the named checks for the exact revision and environment.

A claim must name its level. Structural compatibility does not imply runtime or security-policy equivalence.

## Obligations

- A registered definition is validated before it is used.
- A run cannot directly mutate its registered definition tree.
- A definition edit proposed by a run is reviewed through a pull request.
- Every Stage resolves to a declared Worker or an explicit validation failure.
- Workers receive no GitHub credentials.
- Only the Orchestrator merges, through a `merge` action that the definition declares. Only the staging deployment honors the opt-in; see [Layout](docs/layout.md).
- Sandboxes deny outbound network access except to the core allowlist and configured hosts.
- Evidence for a claim records the revision, environment, command, result, and remaining uncertainty.

## Evidence

Use the repository checks for implementation claims:

    bun run check
    scripts/validate.sh .prumod-factory
    scripts/check-core.sh

A passing command supports the revision and conditions it actually inspected. It does not prove an unmeasured property.
