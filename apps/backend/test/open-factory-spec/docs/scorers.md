# Scorers (`scorers/<slug>/scorer.md`)

**Scorers** use LLM-as-a-judge rubrics to grade completed factory conversations, giving teams continuous visibility into code quality, test coverage, and agent efficiency over time.

- **Path:** `scorers/<slug>/scorer.md`
- **Schema:** [`schemas/scorer.schema.json`](../schemas/scorer.schema.json)
- **Specification:** [`SPEC.md` §3, §4, & §5.7](../SPEC.md#57-scorers-scorersslugscorermd)

---

## Example

```markdown
---
name: Implementation Code Quality
description: Evaluates whether implementation runs produce merge-ready diffs with test evidence.
stages:
  - implement
labels:
  - value: approve
    score: 1.0
    description: Diff is focused, follows repository conventions, and includes passing test output.
  - value: insufficient_evidence
    score: 0.5
    description: Code change looks plausible, but verification output or edge-case tests are incomplete.
  - value: block
    score: 0.0
    description: Introduces a correctness bug, skips required checks, or modifies out-of-scope files.
passingScore: 0.8
samplingRate: 100
---
# Rubric

Evaluate the completed `implement` stage run as a strict maintainer:

1. Verify that the diff addresses the stated acceptance criteria without unrelated churn.
2. Confirm that unit tests, typechecks, and linters were executed and passed in the transcript.
3. Return `approve` only when the pull request could be merged without follow-up fixes; return `insufficient_evidence` when verification is incomplete; return `block` on correctness or scope issues.
```

---

## Overview

- **Rubric + classification:** YAML frontmatter defines which [`workers`](./workers.md), [`blueprint`](./blueprints.md) stages, or end-to-end tasks to evaluate, the possible classification labels (`0`–`1`), the passing threshold, and what percentage of runs to sample; the Markdown body defines the judging rubric.
- **Independent judge configuration:** Scorers inherit their default model and sandbox from `scorerDefaults` in [`factory.yaml`](./factory.md), separate from production coding workers.

## Further reading

For more detail on how scoring and self-improvement loops are implemented within Warp Factories, see [Configuring Scorers](https://docs.warp.dev/factories/measure-and-improve/scorers/) in the Warp documentation and [Using LLM-as-a-judge to score and improve your software factory](https://www.warp.dev/blog/using-llm-as-a-judge-scoring-to-measure-your-software-factory).
