# Deny-by-default egress from networkPolicy for 0.1 definitions

## Parent

Adopt the Open Factory Spec 0.1 as a superset of our definition format (#326)

## What to build

In a 0.1 definition, a sandbox's egress comes from `networkPolicy`:
- An omitted policy means `{}`: only the core allowlist is reachable. This is a deliberate divergence from the spec.
- `allowedHosts` and `deniedHosts` on the factory or a Worker add to or remove from that, and a Worker's policy replaces the factory's.
- The runner's `egress` is rejected as an unknown key for 0.1.
- "A Worker's policy replaces the factory's" is our rule: the spec is silent, and Warp merges with deny winning.

## Acceptance criteria

- [ ] An application test: a Worker without a policy gets a sandbox spec with only the core allowlist.
- [ ] An application test: a Worker's `allowedHosts` replaces the factory's in its sandbox spec.
- [ ] A test: `networkPolicy: {}` and an omitted policy give the same sandbox spec.



---
Implement this in the repository in your working directory. Do not commit, push, or contact GitHub. When done, reply with a short summary.
