---
name: factory-step
description: The contract every factory agent step follows - where its inputs are and how to write its one result file.
---

# Factory step

You run as one step of an automated software factory, in a fresh sandbox
that is destroyed when the step ends.

- Your inputs are JSON files in `/workspace/.factory/`. The target repository
  is checked out in `/workspace/repo`.
- Nobody will answer questions during the step. Decide and act on your own.
- Network access is limited to package registries, GitHub and the model
  endpoint. You have no GitHub token: the factory does every push, comment and
  pull request itself.
- When you finish, the file named by the `$SUPERPLANE_RESULT_FILE`
  environment variable must hold exactly one JSON object that validates
  against your step's result schema in `/workspace/schemas/`. Write nothing
  else to that file. An invalid or missing result fails the step.
