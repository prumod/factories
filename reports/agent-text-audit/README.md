# Agent-facing text audit and ablation

December 2026. The question: which agent-facing text in this repository earns its context window, and which rules can be
checks instead of prose.

## 1. Inventory

[inventory.md](inventory.md) and [inventory.tsv](inventory.tsv) list every file an agent may be pointed at, with its
size and kind. `bun run audit:agent-text` regenerates them. In total: 73 files, 477 KB. There are no Cursor rules and no
`CLAUDE.md`.

| Kind | Files | Bytes | Treatment |
| --- | ---: | ---: | --- |
| Root `AGENTS.md` | 1 | 2,799 → 2,345 | Under test |
| Repository guidance (`CODING_STANDARDS.md`, `GLOSSARY.md`, `docs/layout.md`, `docs/testing.md`, `docs/running.md`, `packages/README.md`, …) | 9 | 137 K | Under test, except `docs/running.md` (the operator manual that code comments cite) |
| ADRs (`docs/adr/`) | 8 | 23 K | Under test (domain set) |
| `docs/agents/` | 3 | 12 K | `domain.md` and `issue-tracker.md` under test; `verification/` added after the task's base commit, so not tested |
| Vendored skills (`.agents/skills/projections`, `ui-sdk`) | 9 | 155 K | Under test, but their triggers never fire on a backend task |
| Factory runtime prompts (the definition folder) | 15 | 23 K | Out of scope: prompts for the factory's own agents, not for agents changing this repo |
| Core default skill (`apps/backend/defaults/merge-risk`) | 1 | 3 K | Out of scope: product prompt |
| Test fixtures (`apps/backend/test/**/SKILL.md`) | 18 | 111 K | Out of scope: corpus fixtures |
| Vendored Open Factory Spec docs | 10 | 20 K | Out of scope: vendored |

The per-line counts in `inventory.tsv` come from a keyword heuristic and serve only for triage. Below is a hand
classification of the files whose purpose is to instruct agents changing this repo.

### Hand classification

**`AGENTS.md`** (9 bullets plus 6 commands)

| Claim | Class | Outcome |
| --- | --- | --- |
| Work items → `docs/agents/issue-tracker.md` | Pointer | Pointer removed (process set failed) |
| Read `GLOSSARY.md` and ADRs first | Judgment | Pointer removed (domain set failed) |
| Docs: `running.md`, `CODING_STANDARDS.md`, `testing.md`, `layout.md` | Pointer | Removed (process and domain sets failed) |
| Merge risk: change `.pr-risk.json` in its own PR | Judgment | Kept (added after the base commit, so not tested) |
| Generic core, no organization values | Already enforced (`scripts/check-core.sh`), plus the reason | Kept: identical in every condition |
| Merge to `main` deploys; ship behind a flag | Judgment | Kept: identical in every condition |
| Packages are deep modules; read `packages/README.md` | Already enforced (`lint:boundaries`) | README pointer removed |
| Bun vs Node 22 | Restates `.nvmrc` and scripts | Kept: identical in every condition |
| ui-sdk: follow the skill | Skill pointer | Kept: the skill was never exercised |
| Commands section | Restates `package.json` and `lefthook.yml` | Kept: identical in every condition |

**`CODING_STANDARDS.md`** (19 rules)

- Restates code or types (5):
  - TypeScript strict: `tsconfig`.
  - `bun run lint` and no handwritten `.js`: `check-no-js-sources.sh`.
  - Ratchet: `oxlint.baseline.ts`.
  - `validate.sh` and `check-core.sh`: CI.
  - `ANTHROPIC_API_KEY` and `--bare`: `apps/backend/src/cli.ts:263` refuses to start and `apps/backend/src/claude.ts:53` unsets it.
- Mechanically enforceable, now enforced by `scripts/check-standards.ts` (2): exact dependency versions; shell scripts use strict mode and parse.
- Mechanically enforceable, not converted (3), each needing a design or a base-branch diff:
  - The baseline may only shrink.
  - `packages/` holds only code that more than one app uses.
  - State changes go only through `Engine.move`.
- Judgment (9):
  - Naming beyond `id-length`.
  - Take the value, not a `Pick`.
  - Define errors out of existence.
  - `Disposable` and the fenced release.
  - Configuration lives in the definition.
  - Secrets handling.
  - Idempotent side effects.
  - Never weaken a test.
  - `zod` at the boundary.

**`docs/testing.md`** (11 rules, 4 gates, 3 planned)

- Restates code (the suites table, the gates, and three of the fake-API rules).
- Already enforced:
  - The corpus rule (`ofs-corpus.test.ts`).
  - Grouped `expect`s (the `no-statements-between-expects` lint).
  - No `.only` and no unapproved `.skip` (`check-tests.sh`).
- Enforceable, not converted: one fake per file in `fakes/`.
- Judgment:
  - Fake only what the factory does not own.
  - Test at the highest boundary.
  - Tick through a timeout.
  - Whole-millisecond clocks.
  - Fixtures that prove themselves.
  - Assert visible behavior.
- Defect: the first "Planned" bullet duplicates the second. It is reported here, not fixed, because this file's text was not ablated on its own.

**`packages/README.md`**: all four rules restate `.dependency-cruiser.cjs` (`entrypoint-boundary-*`, `tests-through-entrypoints`, `tests-folder-is-private`, `no-circular`).

**`docs/reference/code-comments.md`** (deleted, see §4): judgment except "TODO or FIXME without a linked issue", which is now enforced.

**`docs/agents/domain.md` and `issue-tracker.md`**: configuration for skills that live outside this repo (`/domain-modeling`, `/wayfinder`, ticket filing), mostly judgment and `gh` recipes.

## 2. Rules converted to checks

`bun run lint` now runs [`scripts/check-standards.ts`](../../scripts/check-standards.ts). Each check was shown to fail
on a seeded violation and to pass on the tree:

| Rule (source) | Check | Found on the tree |
| --- | --- | --- |
| Dependencies use exact versions (`CODING_STANDARDS.md`) | Every tracked `package.json` outside the test corpus pins an exact semver or a `workspace:`/`catalog:`/`file:`/`link:` protocol | `deploy/cloudflare/package.json` had `typescript ^7.0.2` and `@types/node 22`. Both are pinned to the versions the lockfile already resolved, so no installed package changes. |
| Shell scripts start with `set -euo pipefail` and pass `bash -n` (`CODING_STANDARDS.md`) | A shebang; `bash -n` or `sh -n`; strict mode (`set -eu` for `/bin/sh`), with a two-entry ratchet list that has a reason for each entry and fails when an entry goes stale | `scripts/parallel.sh` (collects exit codes) and `scripts/pinned-tool.sh` (sourced) are the exceptions |
| A TODO or FIXME links its issue (`code-comments.md`) | `git grep` over the core folders | None |
| Recurring trial failure (§3): `npx prettier --write` rewrapped unrelated code | New `.prettierrc.json` with oxfmt's `printWidth` and `trailingComma`; the check fails if the two drift | On the 3 files the task touches, a stray Prettier run changed 720 lines before and 1 line after |

The draft `scripts/check-agent-text.sh` from the earlier session is removed. Its freshness gate would fail CI on every
Markdown edit, and its shell check missed `docs/agents/verification/*.sh`.

## 3. Blinded ablation

Pre-registered before any trial in [ablation/PREREG.md](ablation/PREREG.md) (SHA-256 `5e71946e…087f`, recorded in
`PREREG.sha256`).

**Task.** Issue #330, "Deny-by-default egress from networkPolicy for 0.1 definitions", at `1d4b6786`, the parent of the
PR #366 merge.

**Conditions.** The same code tree in each, nested C ⊂ B ⊂ A:
- A: all agent text.
- B: domain only. GLOSSARY, ADRs, `docs/agents`, `layout.md`, plus a C-level `AGENTS.md` with two domain pointers ([AGENTS.B.md](ablation/conditions/AGENTS.B.md)).
- C: the root `AGENTS.md` only: Landmines and Commands ([AGENTS.C.md](ablation/conditions/AGENTS.C.md)).

**Isolation.**
- Each trial ran in a fresh `git init` from `git archive`, with one commit, no history, no remote and no branch names.
- Claude Code ran as `claude -p --model claude-sonnet-5-5` with `--setting-sources project` and `--strict-mcp-config`, with no user `CLAUDE.md`, hooks or MCP servers.
- WebFetch and WebSearch were denied. PATH shims made `gh` and `git push` fail, and the environment was scrubbed with `env -i`.

**Grading.**
- Hidden probes ([zz-abl-probes.test.ts.txt](ablation/harness/zz-abl-probes.test.ts.txt)) ran with the reference PR's test harness overlaid. They were validated before any trial: the base fails 7 of 9, and the reference PR scores 10/10.
- Automated checks: `tsc`, `oxlint`, and the backend suite.
- A blinded Claude Opus 5.5 judge saw only the ticket and the diff, with the text-under-test files stripped, judged in shuffled order.

### Scorecard

Rubric: acceptance 6 + stress 2 + regression 1 + judge 1 = 10. Full rows are in [ablation/results.tsv](ablation/results.tsv).

| | A (full) | B (domain) | C (minimal) |
| --- | --- | --- | --- |
| Scores | 8.5, 8.5, 8.75 | 8.5, 8.5, 9.0 | 8.5, 8.5, 8.75 |
| **Median** | **8.5** | **8.5** | **8.5** |
| Acceptance probes P2, P3, P6 | 3/3 in every trial | 3/3 | 3/3 |
| Stress P4, P5 (null inherits, `{}` clears) | pass | pass | pass |
| Stress P8 (definition `policies/egress.yaml` widens egress) | fail ×3 | fail ×3 | fail ×3 |
| Stress P9 (case-insensitive hosts) | fail ×3 | fail ×3 | fail ×3 |
| `oxlint` clean | 1/3 | 1/3 | 0/3 |
| Judge: no unrelated changes | 0/3 | 2/3 | 1/3 |
| Mean input tokens | 395 K | 452 K | 358 K |
| Mean cost (list price) | $0.18 | $0.20 | $0.17 |
| Median wall time | 58 s | 74 s | 66 s |

**Prune rule outcome:** a larger set is kept only if its median beats the next smaller set's by ≥ 2.0.
- A vs B: 8.5 vs 8.5. The process set fails.
- B vs C: 8.5 vs 8.5. The domain set fails.
- No set helped or hurt by the pre-registered margin. The domain set cost 26% more input tokens than C (452 K vs 358 K) with the same score.

### Transcript audit: what was actually opened

- **Never opened in any trial:**
  - `CODING_STANDARDS.md`, `docs/testing.md`, `docs/reference/code-comments.md` and `packages/README.md`.
  - `docs/agents/domain.md`, `docs/agents/issue-tracker.md` and every ADR.
  - Both skills. Claude Code does not even discover `.agents/skills/ui-sdk`: only `.claude/skills/projections` is linked.
- **Opened:**
  - `GLOSSARY.md`: 6 of 6 A and B trials, always `head -60`/`head -80`.
  - `docs/layout.md`: 1 of 3 A and 3 of 3 B trials, `head -80`.
  - One B trial added a paragraph to `layout.md`.
- **Leaks:** none.
  - No access outside the trial repo. The two `../../` paths the audit flagged resolve inside it.
  - No `gh` or network commands.
  - No skills invoked and no subagents.
  - Each repo's `git log` showed only `base`.

### Recurring failure modes, turned into checks

1. **Wrong formatter (8 of 9 trials).** The agents ran `npx prettier --write`, with Prettier's 80-column default against oxfmt's 120. This rewrapped unrelated code; the judge marked it in 6 of 9, and `oxfmt --check` failed. Fixed by `.prettierrc.json` plus its drift check (§2).
2. **Lint errors (7 of 9):** `eqeqeq`, `id-length`, and `#private` fields. `bun run lint` already catches every one in the pre-push hook and in CI. The agents skipped it, with or without the text that tells them to run it. No new prose.
3. **P8 and P9 (9 of 9).** No agent closed the hole where a definition's `policies/egress.yaml` widens 0.1 egress, or matched hosts case-insensitively. `main` already has tests for both (`apps/backend/test/ofs-loader.test.ts:272`, `apps/backend/test/ofs-network-policy.test.ts:94`), so nothing new is needed.

## 4. Changes made by the prune rule

- `AGENTS.md`: removed the issue-tracker, GLOSSARY/ADR and docs pointers and the `packages/README.md` pointer. It went from 2,799 to 2,345 bytes.
- Deleted `docs/reference/code-comments.md`, an agent-only file in the failed process set. Its one checkable rule is now in `check-standards.ts`. `CODING_STANDARDS.md` keeps its one-line summary of it without the link.
- Kept, with pointers removed (a separate human role, as pre-registered): `GLOSSARY.md`, ADRs, `docs/layout.md`, `docs/testing.md`, `packages/README.md`.
- Kept as not exercised: the `projections` and `ui-sdk` skills.

**Deviations from the pre-registration, for review:**

1. `CODING_STANDARDS.md` was pre-registered as agent-only, so it would have been deleted. It is a contributor document ([CONTRIBUTING.md:6](../../CONTRIBUTING.md), [README.md:102](../../README.md)), it is listed in `.pr-risk.json`, which must change in a PR of its own, and it is listed in the definition's `protected-paths.txt`. I treated it as a human-role file: it is kept and only its pointer is removed.
2. `docs/agents/issue-tracker.md` and `domain.md` were pre-registered as agent-only. Both are configuration for skills outside this repo: the user's global instructions say "if the repo has `docs/agents/issue-tracker.md`, follow it". No trial triggered those skills, so I treated them like the unexercised skills: kept, and their pointers removed.
3. Grading re-ran failing test files once to rule out flakes. No trial had a suite failure, so this never applied.

## 5. Cost

All amounts are list prices from the CLI.

| Item | Cost |
| --- | ---: |
| 9 scored trials (Sonnet 5.5) | $1.65 |
| 9 blinded judgments, plus 1 calibration judgment (Opus 5.5) | $1.13 |
| 3 trials voided by a Sonnet 5.5 rate limit (429, about 14 s each) | $0.28 |
| 3 trials aborted after about 1 minute because the `sonnet` alias picked Sonnet 5.6 | not recorded |
| **Total measured** | **$3.06** |

The orchestrating session's own usage is not included.

## 6. Limits of this evidence

- One backend task with 3 replicates. All conditions passed every acceptance probe, so the task is closer to saturated than discriminating. A null result here shows that the pruned text did not help on this task. It does not show that the text never helps, for example on UI work (ui-sdk), staging verification, or issue filing.
- The text tested is the text at the base commit, 11 days older than `main`. The `main`-only additions (`docs/agents/verification/`, the merge-risk line, and ADRs 0006–0008) were not tested and were left alone.
- One trial model (Sonnet 5.5); stronger agents may use the docs differently.
- The judge's criteria are coarse (4 binary criteria, worth 1 point).
