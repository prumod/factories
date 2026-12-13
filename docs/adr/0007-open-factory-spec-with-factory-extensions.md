---
status: accepted
---

# Definitions extend Open Factory Spec 0.1

The loader accepts Open Factory Spec 0.1. It validates with the pinned upstream schemas and adds the factory's own fields through an overlay. A spec feature that changes execution or access and cannot run here fails validation with a named reason. Measurement and notification features that validate but do not run yet appear with a badge.

Two divergences are deliberate.

- The factory uses plain keys for its extensions, including Stakes, guardrails and `comment: <output>` on a leaf Stage. The `comment` key lets a Stage name an output for the core to post on the issue once per visit. A file using these extension keys needs the runtime overlay to pass schema validation.
- Omitting `networkPolicy` limits network access to the core allowlist. Open Factory Spec describes an omitted policy as allowing all. A Worker's policy replaces the factory's policy when specified. The core applies the effective policy's allowed and denied hosts over its allowlist.

The cutover retires the earlier definition format after the registered factories move to 0.1. Historical run records retain the state names they recorded.

[OFS adoption decisions](https://github.com/prumod/factories/issues/326#issue-6933975990) · [Stage comments (#308)](https://github.com/prumod/factories/issues/308)
