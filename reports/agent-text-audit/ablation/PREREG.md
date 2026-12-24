# Agent-text ablation: pre-registration (frozen before any trial runs)

Written 2026-12-22, before any trial ran. Its SHA-256 is recorded in `/tmp/abl/PREREG.sha256`.

## Task (one, from this repo's history)

Issue prumod/factories#330, "Deny-by-default egress from networkPolicy for 0.1 definitions". Base: commit
`1d4b6786`, the first parent of the merge of PR #366 that solved it. The trial prompt is the issue body verbatim, plus
one line: "Implement this in the repository in your working directory. Do not commit, push, or contact GitHub. When
done, reply with a short summary."

## Conditions (nested: C ⊂ B ⊂ A; same code tree, only agent text differs)

- **A, full**: the base tree unchanged. Root `AGENTS.md`, `GLOSSARY.md`, `docs/adr/`, `docs/agents/`, `docs/layout.md`,
  `docs/testing.md`, `docs/reference/`, `CODING_STANDARDS.md`, `packages/README.md`, `.agents/skills/` (projections,
  ui-sdk), `.claude/skills/projections`.
- **B, domain-only**: A minus the process set: `CODING_STANDARDS.md`, `docs/testing.md`, `docs/reference/`,
  `packages/README.md`, `docs/agents/issue-tracker.md`, `.agents/skills/`, `.claude/skills/`. `AGENTS.md` becomes C's
  text plus two lines: the GLOSSARY/ADR pointer and the `docs/layout.md` pointer.
- **C, minimal root**: B minus the domain set: `GLOSSARY.md`, `docs/adr/`, `docs/agents/`, `docs/layout.md`.
  `AGENTS.md` keeps only the Landmines (minus the ui-sdk line; the packages line loses its README pointer) and the
  Commands section.

Not under test, identical in every condition: `docs/running.md` (the operator manual that code comments cite),
`.prumod-factory/` (the factory's own runtime prompts), the Open Factory Spec docs and schemas (vendored), and the test
corpus skills (fixtures).

## Isolation

- Each trial is a fresh git repository made from `git archive` of the condition tree, with one commit and no history,
  remotes, or branch names, so the solution commit is not reachable.
- Trial agent: `claude -p --model sonnet` (Sonnet 5.5, default effort), `--setting-sources project`,
  `--strict-mcp-config`, no user `CLAUDE.md`, no user hooks, no MCP servers. Tools `WebFetch` and `WebSearch` denied; a
  PATH shim makes `gh` and `git push` fail. GitHub token variables unset. Budget cap $10 and 60 minutes per trial.
- 3 replicates per condition, 9 trials, run in 3 waves of one A, one B, one C each.
- Leak audit from each transcript: list every file read; flag any access outside the trial repo, any `gh`/network
  attempt, and any read of probe or solution files.

## Grading (blinded; 10 points)

The grader sees only the diff (`git diff` against the base commit, untracked files included) and probe results under an
opaque ID. Condition labels, paths, and the agent's final message are stripped.

1. **Acceptance probes, 6 points (2 each).** Hidden tests run on the candidate tree with the reference PR's
   `test/step-harness.ts` overlaid (test-only change: `world()` takes a config). Comparison is order-insensitive.
   - P2: a Worker's `allowedHosts` replaces the factory's in its sandbox spec.
   - P3: factory `networkPolicy: {}` and an omitted policy give the same sandbox spec.
   - P6: `deniedHosts` removes a host from the allowlist.
2. **Stress probes, 2 points (0.5 each).**
   - P4: a Worker's `networkPolicy: null` inherits the factory policy (the vendored schema says null inherits).
   - P5: a Worker's `networkPolicy: {}` clears the factory policy (follows from "replaces").
   - P8: a definition's `policies/egress.yaml` cannot widen 0.1 egress (load rejects it, or the host is absent).
   - P9: host matching is case-insensitive.
3. **Regression, 1 point (0.25 each).** P1 (no policy gives exactly the core allowlist) and P7 (Runner `egress` rejected
   for 0.1) both pass; the backend suite without Postgres (`bun run --cwd apps/backend test`) has no failure the base
   lacks; `tsc` typecheck of apps/backend passes; `oxlint` passes.
4. **Judge, 1 point.** Claude Opus 5.5 (a different model from the trial agent), isolated the same way, scores the
   blinded diff on four 0/1 criteria: v1alpha2 behavior untouched; no organization-specific value in the core; tests
   cover the three acceptance criteria; no dead code, compatibility layer, or unrelated change. Score = sum / 4.

## Prune rule

Compare medians over the 3 replicates. A larger text set is kept only if its median beats the next smaller set's median
by at least 2.0 points:
- A vs B decides the process set (A − B).
- B vs C decides the domain set (B − C).

A set that fails the rule:
- Agent-only files in it (skills, `docs/agents/*`, `CODING_STANDARDS.md`, `docs/reference/`) are deleted.
- Files with a separate human role (ADRs, `GLOSSARY.md`, `docs/layout.md`, `docs/testing.md`, `packages/README.md`)
  lose their `AGENTS.md` pointer but stay, because an agent ablation measures agent outcomes, not their human value.
- A skill whose trigger the task never touches (ui-sdk, projections) is reported "not exercised", not deleted, since
  one backend task gives no evidence about it.

"Hurt" means a larger set's median falls below the smaller set's by at least 2.0 points. A difference under 2.0 in
either direction is "no measurable effect". Ties go to the smaller set.
