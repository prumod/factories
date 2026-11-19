Factory run `run-1` for #7. Closes #7.

## Plan

Do it

1. one
2. two

Risk: low

## Verifier verdict

**PASS** on `abc` by `m-v` (coder: `m-c`). Tamper check: **clean**.

all good

| Check | Result | Detail |
|---|---|---|
| a | pass | x/y |
| b | fail |  |

## Evidence

- [log.txt](https://github.com/acme/api/blob/factory/issue-7-x-evidence/log.txt)

![s.PNG](https://github.com/acme/api/blob/factory/issue-7-x-evidence/s.PNG?raw=true)

<details><summary>Test output (tail)</summary>

```
1 failed
```
</details>

A human reviews and merges this PR. The factory never merges.
