Factory run `run-42` for #7. Closes #7.

## Plan

Update auth handler

1. Edit auth.ts

Risk: medium. Touches auth

## Verifier verdict

**PASS** on `abc1234` by `example-opus-1` (coder: `example-sonnet-1`). Tamper check: **clean**.

All checks passed

| Check | Result | Detail |
|---|---|---|
| tests | pass | 12 passed |

## Evidence

- [test.log](https://github.com/acme/app/blob/factory/evidence/run-42/test.log)

<details><summary>Test output (tail)</summary>

```
ok 12
```
</details>

A human reviews and merges this PR. The factory never merges.
