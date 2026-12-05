# Repeated-decision measure (prototype)

Reference prototype for the spec issue. Not meant to merge as-is.

- `run.sh <repo root>`: runs the backend suite with `record-returns-plugin.cjs` (records which `if` branches ran and the value each `return`/`throw` inside them produced), then `measure.cjs` under both equality rules (`kind`: errors by class; `msg`: errors by class + message with digit-bearing tokens replaced).
- `out/report-kind.txt`, `out/report-msg.txt`: the results on commit `5e08a4d` of `apps/backend/src` (75 files, 1,872 tests passed).
