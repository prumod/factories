# AGENTS.md

- Work items: https://github.com/prumod/factory/issues (see `docs/agents/issue-tracker.md`).
- Before claiming any change works, read `docs/agents/verification/README.md`. `docs/agents/verification/scripts/acceptance.sh` is the acceptance check: never weaken, skip or edit its checks to make them pass.
- Read the root `GLOSSARY.md` and relevant ADRs in `docs/adr/` first (`docs/agents/domain.md`).
- Docs: run/setup `docs/running.md`, code rules `CODING_STANDARDS.md`, tests `docs/testing.md`, repo map `docs/layout.md` (read it before changing definition files, the template event system or the core).

## Landmines

- `apps/backend` is a generic core: it must hold nothing specific to one organization (`scripts/check-core.sh` fails CI). Organization values go in `definitions/<name>/`.
- Packages are deep modules: read `packages/README.md` before adding or importing one (`bun run lint:boundaries` enforces boundaries).
- Bun runs scripts and installs; Node 22 runs the core, `tsc` and vitest.
- ui-sdk: before using it, follow the ui-sdk skill if installed and read `node_modules/@ui-sdk/react/docs/llms.txt`. For a new component, also search `core.md` in that folder by heading and read `rendering.md`.

## Commands

- Before a push or a claim that a change works: `bun run check`. `bun run ci` adds dashboard E2E; CI runs `check` and `e2e` as two parallel jobs. `bun install` installs the lefthook pre-push hook (`lefthook.yml`): typecheck, definitions validation and `scripts/check-core.sh`, about 30 seconds. It does not run the tests; skip it once with `LEFTHOOK=0 git push`.
- `bun run test` starts a throwaway Postgres. Without a database: `bun run --cwd apps/backend test`. Test paths are relative to `apps/backend`.
- One E2E file without rebuilding: `apps/backend/test/with-postgres.sh bun run --cwd apps/browser e2e e2e/shell.spec.ts`. First time on a machine: `bunx --cwd apps/browser playwright install --only-shell chromium`.
- `scripts/validate.sh [DIR]` validates definitions; it uses `apps/backend/dist/` and rebuilds it when missing or stale.
- Machine setup: `scripts/setup.sh doctor` says what is missing (subcommands: `github-app create`, `github-app --key PATH`, `env`, `prepare`).
- One acceptance check: `set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh <check>`
- Server: `bun run server`; logs: `docker compose -f deploy/docker-compose.yml logs -f factory`.
