# OFS 0.1 compatibility

prumod/factories uses a layered compatibility model.

## Layers

- OFS 0.1 schema. The loader accepts the supported Open Factory Spec 0.1 files and validates them with the pinned schemas.
- Prumod extensions. The factory overlay adds project-specific fields such as guardrails, Stakes, and Stage comments.
- Prumod Secure Defaults. Sandboxes deny outbound network access except to the core allowlist and hosts that configuration allows.
- Migration behavior. There is no import tool. Follow the [migration guide](running.md#migrate-a-definition-to-open-factory-spec-01). A future import tool must show the selected compatibility profile and any behavior that differs from the source runner.

## Network policy

OFS 0.1 describes an omitted networkPolicy as allowing outbound hosts. Prumod keeps its core outbound-host allowlist when the field is omitted. This is a deliberate runtime and security-policy difference, while the definition remains structurally compatible.

A compatibility claim must say which layer it covers. “OFS 0.1 compatible” without a layer is incomplete.

## Sources of truth

- ADR 0007 records the current deliberate divergences.
- Layout describes the runtime egress allowlist and definition layout.
- The Open Factory Spec schemas define the pinned schema inputs.
