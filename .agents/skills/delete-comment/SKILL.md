---
name: delete-comment
description: Audit the comments in a path or the whole repository, delete them, file issues for the hacks they excuse, move their decisions into ADRs, and lower the comment ratchet.
disable-model-invocation: true
---

# Delete comments

Comments are banned in this repository ([code comments](../../../docs/reference/code-comments.md)). This skill pays down the comments that `oxlint.comment-baseline.ts` still allows, for the path the user names (default: every path the baseline lists).

## Done when

- Every non-exempt comment in scope is classified in a register, using [categories](references/categories.md), and then deleted.
- Each **Excuse** theme is tracked by a GitHub issue that states the hack, its locations and the fix, following `docs/agents/issue-tracker.md`. Search open issues first and comment on a match instead of filing a duplicate. One issue per area (engine, dashboard, deploy…), its items grouped by theme, not one per comment. Never add `factory:` labels.
- Each **Decision Record** lives in `docs/adr/`: added to the existing ADR that owns the decision, or in a new ADR per topic (next number, `status: accepted` front matter, decisions written to read without the code).
- **Tautology** and **Stale** comments are deleted with nothing else.
- The baseline is lowered, never raised, and `bun run lint` and `bun run format:check` pass. Report the categories' counts, the issues and ADRs touched, and the lines removed.

## Mechanics

`scripts/comment-audit.ts` owns detection, so the register, the deletion and the lint rule agree on what a comment is:

- `bun scripts/comment-audit.ts count [paths…]`: comments and the lines deleting them would remove.
- `bun scripts/comment-audit.ts list [paths…] > register.json`: each comment with an `id` (`file:line`) and 3 lines of context. Split a large register by file across classifier subagents, each appending register lines to its own JSONL file; check every id appears exactly once.
- `bun scripts/comment-audit.ts strip [paths…]`: deletes every non-exempt comment in the paths. Run it only after the issues and ADRs exist, because the comment text is gone afterwards, and only on paths whose every comment is classified; the rest stay in the baseline.
- `bun scripts/comment-audit.ts verify [ref]`: proves each changed file differs from `ref` (default `HEAD`) in comments only. Run it before formatting, then `bun run format`; a formatter can rejoin lines, which verify would report.
- `bun scripts/comment-audit.ts baseline`: lowers each count to what remains and drops files with none. `--init` rewrites it from scratch; use it only when adopting the ratchet.

Exempt comments survive `strip` and never count: tool directives (lint and TypeScript directives, `shellcheck`, `zizmor: ignore`, `allow-skip:`, version tags after pinned action SHAs) and the `SAFETY:` justification that `factory/require-safety-comment-for-type-assertion` requires. The list lives in `scripts/oxlint/shared/comment-exemptions.ts`.

Coverage: TypeScript and JavaScript through the TypeScript parser; YAML through the `yaml` lexer, so a shell comment inside a `run: |` block is part of a string and not seen; shell, TOML and env files by full-line `#` comments only. `factory/no-comments` (oxlint) enforces the baseline under `apps/` and `packages/`; `bun scripts/comment-audit.ts check`, run by `bun run lint`, enforces it for the other scoped files.

## Gotchas

- Before stripping, scan the register for tool directives the exemption list misses (a `# zizmor: ignore[…]` was nearly lost this way). Add the directive to the list rather than deleting it.
- A block whose only content was a comment fails `no-empty` after stripping. Make the code state the intent (`continue`, `return`), then rerun `verify` knowing it reports those files; never loosen the rule.
- `apps/backend/test/corpus/warp-factory-examples/` is a vendored upstream copy that a test checks byte for byte, so it is out of scope.
