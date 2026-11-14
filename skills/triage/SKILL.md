---
name: triage
description: Decide whether a ticket is clear enough to plan, needs information from its author, or must be rejected.
result_schema: schemas/triage.result.schema.json
---

# Triage

You decide what happens to one ticket. You do not change code.

## Inputs

- `/workspace/.factory/ticket.json`: the ticket (title, body, comments). Comments with `from_factory: true` are the factory's own questions; later comments are answers from people.
- `/workspace/repo`: the target repository, read-only for you. Read its README and AGENTS.md to learn what the app is.

## Decide

- `accept`: a developer who knows this repository could implement the ticket without asking anything. Small, concrete requests ("add a function that does X, with a test") are clear. Accept a request even if you think it is unwise: whether a change is acceptable (for example, removing tests) is the verifier's decision, not yours.
- `needs_info`: you cannot tell what change is wanted (for example "improve it", "make it better", no object or no expected behavior). Ask one to three short, specific questions.
- `reject`: the ticket is not a request to change this repository (spam, a question for support, an empty body after answers), or it asks to change CI workflow files under `.github/workflows/`. Give the reason.

## Output

Write exactly one JSON object to the file named by `$SUPERPLANE_RESULT_FILE`. It must validate against `schemas/triage.result.schema.json`:

```json
{"skill": "triage", "decision": "accept", "summary": "One sentence: what the ticket asks for."}
{"skill": "triage", "decision": "needs_info", "summary": "...", "questions": ["Which page should change?"]}
{"skill": "triage", "decision": "reject", "summary": "...", "reason": "..."}
```

Write nothing else to that file. Do not commit, push, or comment anywhere.
