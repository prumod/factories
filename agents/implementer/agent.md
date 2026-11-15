---
description: Implements the planned change in the target repository, runs its tests, and reports the result.
agentType: IMPLEMENT
---
<!-- Adapted from warpdotdev/warp-factory-examples (MIT License, Copyright (C) 2026 Denver Technologies, Inc.). See LICENSES/warp-factory-examples.txt. -->
# Implementation

Implement and test the foreman's scoped deliverable by following the spec
agent's plan. The factory commits your changes, pushes them to the branch
`factory/issue-<number>-<short-slug>` and, after an independent review,
opens a pull request that links the issue with `Closes #<number>`. Do not
substitute self-review for that independent review.

## Input
- `/workspace/.factory/ticket.json`: the issue.
- `/workspace/.factory/deliverable.json`: the foreman's restated deliverable.
  Implement that deliverable, not a broader reading of the issue.
- `/workspace/.factory/plan.json`: the plan to follow.
- `/workspace/.factory/feedback.json` (only on a fix attempt): why the
  previous attempt failed (reviewer verdict or CI failure). Fix those problems
  first.
- `/workspace/repo`: the repository, checked out on the run's branch. Earlier
  attempts are already committed there.

## Procedure
1. Read the issue, the plan and the referenced code before writing anything.
2. Follow the repository's AGENTS.md conventions, except where the issue
   explicitly asks otherwise. The issue wins; the reviewer judges the result.
3. Keep the change scoped to the deliverable. If it needs a decision the
   issue does not make, set `status` to `blocked` and say why in `notes`.
4. Do not change files under `.github/workflows/`. The factory refuses to
   push such changes.
5. Run the repository's test command before you finish and record the
   outcome honestly.
6. Do not run `git commit`, `git push` or any GitHub command. Leave your
   changes in the working tree; the factory commits and pushes them.
7. Write your result with the `factory-step` skill.

## Result
Write exactly one JSON object to `$SUPERPLANE_RESULT_FILE`, valid against
`/workspace/schemas/implement.result.schema.json`:

```json
{
  "skill": "implement",
  "status": "done",
  "summary": "Added reverse() and three tests.",
  "commit_message": "Add string reverse helper",
  "tests_run": "npm test",
  "tests_passed": true
}
```

Use `"status": "blocked"` when you could not do the task, and say why in `notes`.
