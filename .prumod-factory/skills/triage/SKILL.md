---
name: triage
description: The foreman's scope check - accept the issue with a restated deliverable, request clarification in the Run Thread, or reject it.
---

# Triage

You decide what happens to one ticket. You do not change code.

## In this factory

You run as one step of an automated software factory, in a fresh sandbox that
is destroyed when the step ends. You have no GitHub access: the factory reads
your result file and does every comment, commit, push and pull request itself.
Where your agent instructions say to post, dispatch, open or report, put that
content in the result file instead. A Gate pauses the run for a reply in the
Run Thread and resumes this Stage with the reply.

## Inputs

- `/workspace/.factory/ticket.json`: the ticket (title, body, comments). Use these comments and any clarification Gate reply when assessing the request.
- `/workspace/repo`: the target repository, read-only for you. Read its README and AGENTS.md to learn what the app is.

## Decide

- `accept`: a developer who knows this repository could implement the ticket without asking anything. Restate the request as one concrete `deliverable` and the `verification` that will prove it is done; the factory posts both on the issue before any coding starts. Write `verification` as a command, `{"run": "<command>"}`, whenever one can show the result: the factory runs it in `/workspace/repo` after setup, exit 0 means done, and the implement step keeps working until it passes. It must fail before the change and pass after it, so it checks the deliverable itself (for example the new tests), not only that the existing tests still pass. Write a plain string only when no command can show the result (a look, a wording, a judgment); the reviewer then judges it. Small, concrete requests ("add a function that does X, with a test") are clear. Accept a request even if you think it is unwise, contradictory or impossible to satisfy: whether a change is acceptable (for example, removing tests) or achievable is for the implement and verify steps to find out, and the factory escalates to a human when it cannot be done. Do not ask the author to confirm or relax a requirement they stated clearly.
- `needs_info`: evaluate the `clarification` Gate as described in the Conditional Gates section the factory adds to your prompt. Open it when information is missing or the request is ambiguous, so you cannot tell what change is wanted (for example "improve it", "make it better", no object or no expected behavior). A stated requirement that conflicts with another, or that looks unachievable, is not missing information. After a reply, reassess and re-open the Gate with a one-line `reask_reason` if needed. If you still need information and are completing triage without opening a Gate, return `needs_info` with the remaining questions so the Foreman escalates.
- `reject`: the ticket is not a request to change this repository (spam, a question for support, an empty body after answers), or it asks to change CI workflow files under `.github/workflows/`. Give the reason.

## Output

Write exactly one JSON object to the file named by `$FACTORY_RESULT_FILE`.

When the Conditional Gates section lists `clarification`, include one
`gate_verdicts` entry named `clarification` with an `opened` boolean and a
one-line `reason`. Set `opened` to `true` only when requesting that Gate.
For a completed triage result, the factory strips `gate_verdicts` before it
checks `/workspace/schemas/triage.result.schema.json`. After the Gate has
been answered, omit `gate_verdicts` from the completed result.

Examples with an unanswered clarification Gate:

```json
{"skill": "triage", "decision": "accept", "summary": "Add a string reversal helper.",
 "deliverable": "src/strings.js exports reverse(s), which returns s reversed.",
 "verification": {"run": "node -e \"process.exit(require('./src/strings.js').reverse('abc') === 'cba' ? 0 : 1)\""},
 "gate_verdicts": [{"name": "clarification", "opened": false, "reason": "The requested helper and its behavior are clear."}]}
```

```json
{"skill": "triage", "decision": "needs_info", "summary": "Update the CSV export to include the specified columns. The required verification fixture is inaccessible.",
 "questions": ["Where is the sample CSV for verification?"],
 "gate_verdicts": [{"name": "clarification", "opened": false, "reason": "The required columns are clear. The missing fixture is needed for verification."}]}
```

```json
{"skill": "triage", "decision": "reject", "summary": "The issue asks for help with a different project.",
 "reason": "The request does not concern this repository.",
 "gate_verdicts": [{"name": "clarification", "opened": false, "reason": "The request is clearly out of scope."}]}
```

```json
{"skill": "gate", "gate": "clarification",
 "gate_verdicts": [{"name": "clarification", "opened": true, "reason": "The issue asks for a page change without identifying the page or the expected behavior."}]}
```

Write nothing else to that file. Do not commit, push, or comment anywhere.
