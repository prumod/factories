# Coding standards

These rules apply to the factory's own code (`apps/`, `packages/`, `scripts/`) and its own definition (`.prumod-factory/`).
The target repo's agents follow that repo's own AGENTS.md and standards.

- TypeScript (strict) on Node 22, Node's standard library first — except for cron, timezone, and DST math, which should use a maintained library rather than hand-rolled calendar math. New dependencies go in the `package.json` of the workspace that uses them (e.g. `apps/backend/package.json`) with an exact version.
- Naming & shapes: use full domain names (`workspace`, `matched`, not `ws`, `out`, `py`); return discriminated objects instead of positional `[null, null]` tuples; prefer flat early-return helpers or explicit state machines over deeply nested `if`/`for` blocks. A free function names its verb and its object (`loadBlueprint`, not `load`); a class method may rely on its class (`Blueprint.load`).
- Linting & source files: code must pass `bun run lint` (`oxlint` with `@cloudflare/oxlint-config` and vendored `scripts/oxlint/` rules). Do not commit handwritten `.js` files under `apps/*/src` or `packages/*/src`; prefer TypeScript `private` modifiers over ES `#private` fields.
- Ratcheted lint rules (`id-length`, `id-denylist`, `factory/mysterious-name`, `factory/no-private-fields` and the two type-assertion rules) apply to every file that `oxlint.baseline.ts` does not list for that rule. Fix a listed file, then delete its entry; never add one. `factory/no-statements-between-expects` warns when a statement sits between two `expect` statements of one block.
- Take the value a function needs, not a `Pick<Run, "state">` of its owner: pass `state`. Prefer a static factory on the class (`<Class>.from…`) to a free `make…` function.
- Define errors out of existence: make the unusual case a normal result (deleting an unknown key returns), and throw only for an error no caller can handle.
- Prefer `Disposable` (`using`) for a resource scoped to one block, such as the sandbox of one step. Release a resource that a database row refers to, such as a wait's snapshot, in the same fenced move that drops the row's reference, after the move commits.
- `packages/` holds only code that more than one app uses; code one app uses stays in that app.
- Configuration lives in a definition (a repository's `.prumod-factory/`), never in code. Text the factory posts or sends to an agent is a core template in `apps/backend/src/core-templates.tsx`; a definition cannot supply its own `messages/` or `prompts/` directory, which validation rejects. Code reads the definition through `apps/backend/src/config.ts`.
- Every definition file (everything under `.prumod-factory/`) and every schema under `apps/backend/schemas/` must pass `scripts/validate.sh`. Core code (`apps/`, `packages/`, `scripts/`, `docker/`, `deploy/`) holds no organization-specific value and must pass `scripts/check-core.sh`. Add or change a schema together with the file it checks.
- Secrets:
  - Never log, print, store or post a token. Pass stored text through `apps/backend/src/redact.ts` first.
  - The GitHub token stays in the `factory` service. Sandboxes never receive it.
  - Claude runs only on `CLAUDE_CODE_OAUTH_TOKEN`. Never set `ANTHROPIC_API_KEY`; never use `--bare`.
- Every external side effect (comment, PR, push, notification) is idempotent: record it as a row of the `events` table, written in the same transaction as the change that causes it (`Db.updateRun`, `Db.move`), or find it by its marker before you repeat it. A subscriber of the outbox (`apps/backend/src/event-subscribers.ts`) may see an event twice and must tolerate it.
- State changes go through `Engine.move` so each one lands in `run_states`.
- Tests follow `docs/testing.md`: which suite proves which change, and what to fake. Never weaken a test to make a change pass.
- Validate external inputs (HTTP request bodies, query parameters, webhook payloads) at the boundary with `zod` rather than ad-hoc type guards.
- Shell scripts start with `set -euo pipefail` and pass `bash -n`.

## Comments

Write no comments ([code comments](docs/reference/code-comments.md)): make the code say it, file an issue for a shortcut, and record a decision in an ADR. Only tool directives and `SAFETY:` justifications stay; `factory/no-comments` ratchets the rest down through `oxlint.comment-baseline.ts`.
