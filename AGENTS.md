# AGENTS.md

- Read VISION.md and SPEC.md before changing product scope or a system guarantee.
- Work items: https://github.com/prumod/factories/issues (see `docs/agents/issue-tracker.md`).
- Read the root `GLOSSARY.md` and relevant ADRs in `docs/adr/` first (`docs/agents/domain.md`).
- Before editing `apps/backend`, definition files (`.prumod-factory/`), or the template event system, read `docs/layout.md` first.
- Docs: run/setup `docs/running.md`, code rules `CODING_STANDARDS.md`, tests `docs/testing.md`, repo map `docs/layout.md`.
- Merge risk: `.pr-risk.json` classifies this repo's paths for the [pr-risk](https://github.com/TiagoJacinto/risk-skills/tree/main/skills/pr-risk) skill. pr-risk reads it from the base branch, so change it in a pull request of its own.

## Landmines

- `apps/backend` is a generic core: it must hold nothing specific to one organization (`scripts/check-core.sh` fails CI). Organization values go in a definition: a repository's `.prumod-factory/` folder.
- A merge to `main` deploys production (`.github/workflows/deploy.yml`): ship new behavior behind a flag that is off in production until its staging acceptance passes.
- Packages are deep modules: read `packages/README.md` before adding or importing one (`bun run lint:boundaries` enforces boundaries).
- Bun runs scripts and installs; Node 22 (`.nvmrc`; CI and the image use it) runs the core, `tsc` and vitest.
- ui-sdk: before using it, follow the ui-sdk skill if installed and read `node_modules/@ui-sdk/react/docs/llms.txt`. For a new component, also search `core.md` in that folder by heading and read `rendering.md`.

## Commands

- Before a push or a claim that a change works: `bun run check`. `bun run ci` adds dashboard E2E; CI runs `check` and `e2e` as two parallel jobs. `bun install` installs the lefthook hooks (`lefthook.yml`). Before a commit: the secret scan, the format check, and the workflow lint when a workflow file changes. Before a push: the secret scan of unpushed commits, lint, typecheck and definitions validation, about 30 seconds. The hooks do not run the tests; skip them once with `LEFTHOOK=0 git commit` or `LEFTHOOK=0 git push`.
- `bun run test` starts a throwaway Postgres. Without a database: `bun run --cwd apps/backend test`. Test paths are relative to `apps/backend`.
- One E2E file without rebuilding: `apps/backend/test/with-postgres.sh bun run --cwd apps/browser e2e e2e/shell.spec.ts`. First time on a machine: `bunx --cwd apps/browser playwright install --only-shell chromium`.
- `scripts/validate.sh DIR` validates definitions (this repo's: `scripts/validate.sh .prumod-factory`); it uses `apps/backend/dist/` and rebuilds it when missing or stale.
- Machine setup: `scripts/setup.sh doctor` says what is missing (subcommands: `github-app create`, `github-app --key PATH`, `env`, `prepare`).
- Server: `bun run server`; logs: `docker compose -f deploy/docker-compose.yml logs -f factory`.
