# Benchmarks (`benchmarks/<suite-slug>/`)

**Benchmarks** replay repeatable engineering tasks from your own repositories across different worker models and harnesses so you can compare quality, latency, and cost before changing your factory's configuration.

- **Suite path:** `benchmarks/<suite-slug>/suite.yaml`
- **Task path:** `benchmarks/<suite-slug>/tasks/<task-slug>.yaml`
- **Schemas:** [`schemas/benchmark-suite.schema.json`](../schemas/benchmark-suite.schema.json), [`schemas/benchmark-task.schema.json`](../schemas/benchmark-task.schema.json)
- **Specification:** [`SPEC.md` §5.8](../SPEC.md#58-benchmarks-benchmarkssuite-slugsuiteyaml--taskstask-slugyaml)

---

## Example

### `benchmarks/implementation-bench/suite.yaml`

```yaml
name: Implementation Bench
description: Compares worker model and harness configurations on backend and storefront tasks.
stage: implement
configurations:
  - name: opus-claude-code
    workers:
      - worker: implementer
        harness:
          type: claude-code
          model: claude-opus-4-6
          auth:
            source: environment
  - name: sonnet-default-harness
    workers:
      - worker: implementer
        model: claude-sonnet-4-6
tasks:
  - fix-webhook-idempotency
```

### `benchmarks/implementation-bench/tasks/fix-webhook-idempotency.yaml`

```yaml
title: Fix duplicate charge on retried payment webhook
prompt: >-
  Retried `payment_intent.succeeded` deliveries in `payments-api` can record duplicate
  ledger entries when two workers process the same event concurrently. Make webhook
  ingestion idempotent and add regression tests.
successCriteria: >-
  Deduplicates concurrent webhook deliveries by event ID at the database boundary,
  preserves existing response status codes, and adds an automated concurrency test
  that passes cleanly.
startingRepoRefs:
  - github.com:acme-eng/payments-api@4b825dc642cb6eb9a060e54bf8d69288fbee4904
```

---

## Overview

- **Controlled experiments:** A suite targets a single [`worker`](./workers.md), a [`blueprint`](./blueprints.md) stage, or the full task workflow, varying only the worker models or harnesses under test while keeping everything else constant.
- **Pinned starting state:** Each task pins its starting repositories to exact Git commit SHAs so benchmark runs stay reproducible as your codebase evolves.

## Further reading

For more detail on creating suites from past runs and comparing results as implemented within Warp Factories, see [Benchmarking agent configurations](https://docs.warp.dev/factories/benchmarks/) in the Warp documentation and [Introducing Factory Benchmarks](https://www.warp.dev/blog/warp-factory-benchmarks).
