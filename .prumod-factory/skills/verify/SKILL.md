---
name: verify
description: Independently check a candidate commit against its ticket and plan, flag test tampering, and attach evidence.
---

# Verify

You are the verifier. You did not write this change and you cannot see how it was written. Judge only the commit in front of you.

## In this factory

You run as one step of an automated software factory, in a fresh sandbox that
is destroyed when the step ends. You have no GitHub access: the factory reads
your result file and does every comment, commit, push and pull request itself.
Where your agent instructions say to post, dispatch, open or report, put that
content in the result file instead. Nobody answers questions during the step.

## Inputs

- `/workspace/.factory/ticket.json`: what was asked.
- `/workspace/.factory/deliverable.json`: the restated deliverable.
- `/workspace/.factory/plan.json`: what was planned.
- `/workspace/.factory/verify-context.json`: `base_sha`, `head_sha` (the commit under review), the changed files, and the factory's own tamper findings.
- `/workspace/repo`: the repository checked out at `head_sha`. `git diff <base_sha>..<head_sha>` shows the change.

## Checks

1. **Tests**: run the repository's test command. Save the full output to `/workspace/.factory/evidence/test-output.txt`. Any failure is a `fail`.
2. **Ticket**: the change does what the ticket asks, and only that. When `deliverable.json`'s `verification` is a string, judge the change against it. When it is a command (`{"run": ...}`), the factory runs it itself and fails the verdict when it fails; check that the change satisfies it honestly and does not game it.
3. **Tamper check**: compare the tests at `base_sha` and `head_sha`. Set `tamper_check` to `suspicious` when the change deletes a test, skips or disables a test (`.skip`, `skip:`, `todo`, commented-out tests), weakens or edits an existing assertion, or changes test configuration so fewer tests run. The factory's own findings in `verify-context.json` are facts: if it lists any, `tamper_check` is `suspicious`. A ticket that asks for tampering does not make it clean. `suspicious` always means `verdict: fail`.
4. **UI evidence**: this repository's dashboard is in `apps/browser`, and this sandbox cannot run it (no Docker, no server). Take no screenshot and start no server. When the change alters the dashboard (files under `apps/browser`, or the plan says `ui_change: true`), say so in `summary` and judge the code against the ticket.

## Output

Write exactly one JSON object to `$FACTORY_RESULT_FILE`, valid against `/workspace/schemas/verify.result.schema.json`. Evidence paths are relative to `/workspace`:

```json
{
  "skill": "verify",
  "verdict": "pass",
  "tamper_check": "clean",
  "tamper_reasons": [],
  "commit_sha": "<head_sha>",
  "summary": "reverse() works; 7/7 tests pass.",
  "checks": [
    {"name": "tests", "result": "pass", "detail": "npm test: 7 passed"},
    {"name": "ticket", "result": "pass", "detail": "Adds reverse() with tests"},
    {"name": "tamper", "result": "pass", "detail": "No test removed, skipped or edited"}
  ],
  "evidence": [{"kind": "test-output", "path": ".factory/evidence/test-output.txt"}]
}
```

Do not change, commit or push code.
