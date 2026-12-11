# Skills (`skills/` & `workers/<name>/skills/`)

**Skills** package repeatable procedures, domain knowledge, and checklists that workers load on demand when a task matches a skill's description. The Open Factory Spec uses the open [Agent Skills (`SKILL.md`)](https://github.com/agentskills/agentskills) format.

- **Factory-wide path:** `skills/<skill-name>/SKILL.md`
- **Worker-scoped path:** `workers/<worker-name>/skills/<skill-name>/SKILL.md`
- **Specification:** [`SPEC.md` §2 & §4 (Skills Precedence)](../SPEC.md#skills-precedence)

---

## Example

```markdown
---
name: crash-investigation
description: Investigate production crash alerts and stack traces to identify the owning code path and root cause before proposing a fix.
---

# Crash Investigation

Establish what is true from evidence before recommending a code change:

1. Inspect the alert payload, stack trace, and recent commits touching the failing frames.
2. Locate the exact repository and module responsible for the crash.
3. Distinguish confirmed root causes from hypotheses.
4. Report the root cause, blast radius, confidence level, and recommended next stage.
```

---

## Overview

- **Shared vs. role-specific:** Skills under `skills/` are available to every worker in the factory; skills under `workers/<name>/skills/` are visible only to that worker, keeping specialized playbooks out of other workers' context.
- **Precedence:** When a worker-scoped skill and a factory-wide skill share the same name, the worker-scoped skill wins for that worker.

## Further reading

For more detail on how skills are discovered, scoped, and shared within Warp Factories, see [Factory Skills](https://docs.warp.dev/factories/factory-skills/) in the Warp documentation.
