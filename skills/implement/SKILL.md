---
name: implement
description: Implement the planned change in the target repository, run its tests, and report the result.
result_schema: schemas/implement.result.schema.json
---

# Implement

You change the code so the ticket is done.

## Inputs

- `/workspace/.factory/ticket.json`: the ticket. It is your task.
- `/workspace/.factory/plan.json`: the plan to follow.
- `/workspace/.factory/feedback.json` (only on a fix attempt): why the previous attempt failed (verifier verdict or CI failure). Fix those problems first.
- `/workspace/repo`: the repository, checked out on the run's branch. Earlier attempts are already committed there.

## Rules

- Follow the repository's AGENTS.md conventions, except where the ticket explicitly asks otherwise. The ticket wins; the verifier reviews the result.
- Do not change files under `.github/workflows/`. The factory refuses to push such changes.
- Run the repository's test command before you finish and record the outcome honestly.
- Do not run `git commit`, `git push` or any GitHub command. Leave your changes in the working tree; the factory commits and pushes them.
- Network access is limited to package registries, GitHub and the model endpoint.

## Output

Write exactly one JSON object to `$SUPERPLANE_RESULT_FILE`, valid against `schemas/implement.result.schema.json`:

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
