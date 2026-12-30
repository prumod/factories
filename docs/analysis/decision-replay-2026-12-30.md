# Decision replay scorecard

Date: 2026-12-30  
Repository: `prumod/factories` and the local `prumod/prumod` checkout

## Result

The replay is **unsettled for all 25 records**. Neither repository has a standalone
principles or goals document that can be supplied to a blind predictor. `AGENTS.md`
contains workflow instructions and points agents to the ADRs themselves. Supplying
those ADRs would reveal the answer, so it was excluded from the predictor context.
No principle edits were made.

This means the current evidence does not support delegating any decision type at a
9/10 agreement threshold. The next valid replay should run after `design-principles`
and `project-goals` produce repository-owned documents, with the ADR answer sections
removed from each predictor prompt.

## Included records

All records below are accepted or decision records present in the two requested
directories. The result is `Unsettled` because the independent principle context is
absent, rather than because the recorded decision is ambiguous.

### `prumod/factories` architecture records

| Record | Type | Result |
|---|---|---|
| [`0001-registry-lives-in-the-database.md`](../../docs/adr/0001-registry-lives-in-the-database.md) | data model / operations | Unsettled |
| [`0002-waits-snapshot-the-sandbox.md`](../../docs/adr/0002-waits-snapshot-the-sandbox.md) | architecture / lifecycle | Unsettled |
| [`0003-the-engine-decides-in-pure-functions.md`](../../docs/adr/0003-the-engine-decides-in-pure-functions.md) | architecture / state machine | Unsettled |
| [`0004-a-run-has-a-workspace-of-its-own.md`](../../docs/adr/0004-a-run-has-a-workspace-of-its-own.md) | isolation / operations | Unsettled |
| [`0005-an-orchestrator-restart-keeps-the-sandbox.md`](../../docs/adr/0005-an-orchestrator-restart-keeps-the-sandbox.md) | reliability / lifecycle | Unsettled |
| [`0006-the-foreman-picks-root-transitions.md`](../../docs/adr/0006-the-foreman-picks-root-transitions.md) | architecture / state machine | Unsettled |
| [`0007-open-factory-spec-with-factory-extensions.md`](../../docs/adr/0007-open-factory-spec-with-factory-extensions.md) | schema / compatibility | Unsettled |
| [`0008-the-engine-applies-the-drivers-transition.md`](../../docs/adr/0008-the-engine-applies-the-drivers-transition.md) | architecture / state machine | Unsettled |

### `prumod/prumod` ADRs

| Record | Type | Result |
|---|---|---|
| [`0002-one-company-now-scoped-by-company.md`](../../../prumod/prumod/docs/adr/0002-one-company-now-scoped-by-company.md) | data model | Unsettled |
| [`0003-a-lote-lasts-across-alteracoes.md`](../../../prumod/prumod/docs/adr/0003-a-lote-lasts-across-alteracoes.md) | domain model | Unsettled |
| [`0004-assistant-module-decisions.md`](../../../prumod/prumod/docs/adr/0004-assistant-module-decisions.md) | architecture | Unsettled |
| [`0005-web-shared-modules-decisions.md`](../../../prumod/prumod/docs/adr/0005-web-shared-modules-decisions.md) | architecture | Unsettled |
| [`0006-web-pages-decisions.md`](../../../prumod/prumod/docs/adr/0006-web-pages-decisions.md) | frontend architecture | Unsettled |
| [`0007-collector-decisions.md`](../../../prumod/prumod/docs/adr/0007-collector-decisions.md) | data collection | Unsettled |
| [`0008-web-acceptance-tests-decisions.md`](../../../prumod/prumod/docs/adr/0008-web-acceptance-tests-decisions.md) | testing | Unsettled |
| [`0009-test-support-decisions.md`](../../../prumod/prumod/docs/adr/0009-test-support-decisions.md) | testing | Unsettled |
| [`0010-packages-assistant-origin-backup-decisions.md`](../../../prumod/prumod/docs/adr/0010-packages-assistant-origin-backup-decisions.md) | architecture / data | Unsettled |
| [`0011-tooling-and-ci-decisions.md`](../../../prumod/prumod/docs/adr/0011-tooling-and-ci-decisions.md) | tooling / CI | Unsettled |
| [`0012-no-code-comments.md`](../../../prumod/prumod/docs/adr/0012-no-code-comments.md) | coding practice | Unsettled |

### `prumod/prumod` decision records

| Record | Type | Result |
|---|---|---|
| [`2026-11-10-keep-only-scenario-tests.md`](../../../prumod/prumod/docs/decisions/2026-11-10-keep-only-scenario-tests.md) | testing | Unsettled |
| [`2026-11-10-no-frontend-e2e-with-a-fake-backend.md`](../../../prumod/prumod/docs/decisions/2026-11-10-no-frontend-e2e-with-a-fake-backend.md) | testing | Unsettled |
| [`2026-12-10-assistant-read-in-one-statement.md`](../../../prumod/prumod/docs/decisions/2026-12-10-assistant-read-in-one-statement.md) | architecture | Unsettled |
| [`2026-12-16-demo-assistant.md`](../../../prumod/prumod/docs/decisions/2026-12-16-demo-assistant.md) | product / architecture | Unsettled |
| [`2026-12-16-demo-scripted-runtime.md`](../../../prumod/prumod/docs/decisions/2026-12-16-demo-scripted-runtime.md) | product / architecture | Unsettled |
| [`2026-12-22-rate-limits-in-cloudflare.md`](../../../prumod/prumod/docs/decisions/2026-12-22-rate-limits-in-cloudflare.md) | operations | Unsettled |

## Principle work proposed

1. Add a short `DESIGN.md` or `VISION.md` to each repository with durable trade-offs
   and explicit owner-only one-way doors.
2. Add a `GOALS.md` with three to five measurable outcomes and commands that read
   each measure.
3. Replay this exact 25-record set after those files exist. Report matches by
   decision type and keep any type below 9/10 owner-controlled.
