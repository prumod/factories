# Project goals

These goals are the initial measurable contract for prumod/factories. Each current value must be refreshed from the command shown below.

## Definition validity

- Target: All registered factory definitions validate successfully.
- Current value: 7 files validate, with 0 problems, on the current checkout.
- Read it with: scripts/validate.sh .prumod-factory

## Core isolation

- Target: The generic backend contains no organization-specific values.
- Current value: Pass, with 8 definition literals checked, on the current checkout.
- Read it with: scripts/check-core.sh

## Repository gate

- Target: The full repository check passes on the candidate revision.
- Current value: Pass. On main at 0b7b571d, with these documents applied, the run covered 98 test files and 2,477 tests.
- Read it with: bun run check

## Rework rate

- Target: Increase the share of factory pull requests merged without an implementation rework cycle.
- Current value: Not measured yet.
- Read it with: gh pr list --state merged --limit 100 --json number,labels,reviews,mergedAt

The rework definition and a durable measurement command must be added before this goal is used for automatic decisions.
