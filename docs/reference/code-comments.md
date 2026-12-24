# Code comments

Code carries no comments. A comment either repeats the code, goes stale beside it, or excuses code that should say more. Put each kind of knowledge where it stays true:

| What the comment would say | Where it goes instead |
| --- | --- |
| What the code does | Nowhere: the code says it. Rename or restructure until it does. |
| A unit, the meaning of `null`, an ordering, an invariant | The code: a named or branded type, a clearer name, a parser at the boundary. |
| A workaround, shortcut, TODO or known limitation | A GitHub issue (`docs/agents/issue-tracker.md`) that names the fix. |
| A deliberate, non-obvious decision and its reason | An ADR in `docs/adr/`. |
| System-wide boundaries and contracts | The [repo map](../layout.md) or the [glossary](../../GLOSSARY.md). |
| Why a change was made | The commit message. |

## Allowed comments

Two kinds of comment stay, because a tool reads them (`scripts/oxlint/shared/comment-exemptions.ts`):

- Tool directives: lint and TypeScript directives (`oxlint-disable…`, `@ts-expect-error`), `shellcheck`, `zizmor: ignore`, `allow-skip:`, and the version tag after a pinned GitHub Action SHA.
- The `SAFETY:` justification that `factory/require-safety-comment-for-type-assertion` requires before a type assertion.

## Enforcement

The ban covers code and operational configuration under `apps/`, `packages/`, `scripts/`, `deploy/`, `docker/`, `.github/` and `.prumod-factory/`, except the vendored upstream corpus in `apps/backend/test/corpus/warp-factory-examples/`. Prose documentation is not code and is not covered.

- `factory/no-comments` (oxlint) enforces it under `apps/` and `packages/`; `bun scripts/comment-audit.ts check`, run by `bun run lint`, enforces it for the other covered files.
- It is a ratchet: a file listed in `oxlint.comment-baseline.ts` keeps at most its listed count of comments while they are paid down. A file not listed allows none. Lint fails when a file goes over its count, and when it goes under so the count is lowered with `bun scripts/comment-audit.ts baseline`. Never raise a count or add a file.
- To pay down the baseline, run the `/delete-comment` skill (`.agents/skills/delete-comment/SKILL.md`).
