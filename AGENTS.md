# AGENTS.md

- Work items: https://github.com/prumod/factory/issues.
- Verification: read `docs/agents/verification/README.md` before claiming any change works. `docs/agents/verification/scripts/acceptance.sh` is the acceptance check; do not weaken, skip or edit its checks to make them pass.
- Run and set up the factory: `docs/running.md`. Code rules: `CODING_STANDARDS.md`. Tests: `docs/testing.md`. Where things are: `docs/layout.md`.

## Layout

The repo holds a generic core (`apps/backend`), the dashboard (`apps/browser`), shared `packages/` and prumod's factory definitions (`definitions/<name>/`), as bun workspaces. The core holds nothing that belongs to one organization (`scripts/check-core.sh` fails CI if it does). Definition files, the template event system and the path-by-path map of the core are in [docs/layout.md](docs/layout.md): read it before changing them. Packages are deep modules: see [packages/README.md](./packages/README.md) before adding or importing one.


# ui-sdk
Before using ui-sdk, follow the ui-sdk skill if it is installed, and read node_modules/@ui-sdk/react/docs/llms.txt. To build a new component, also search node_modules/@ui-sdk/react/docs/core.md by heading, and read rendering.md next to it.

## Commands

- Install: `bun install` (Bun is the package manager and script runner; Node 22 runs the core, `tsc` and vitest)
- Before a push or a claim that a change works: `bun run check` (build, typecheck, tests with a throwaway Postgres, `validate.sh`, `check-core.sh`). `bun run ci` adds the dashboard E2E; it is what CI runs. `bun install` installs the pre-push hook that runs `check`.
- Build: `bun run build` (typecheck only: `bun run typecheck`)
- Validate the definition: `scripts/validate.sh [DIR]` (DIR defaults to `definitions/`, every definition in it; a DIR without `factory.yaml` means each subdirectory that holds one; runs `node apps/backend/dist/src/validate.js`; builds `apps/backend/dist/` when it is missing or stale)
- Check the core for organization values: `scripts/check-core.sh`
- Unit tests: `bun run test` (starts a throwaway Postgres for the database tests; test file paths are relative to `apps/backend`; without a database: `bun run --cwd apps/backend test`)
- Dashboard E2E tests: `bun run e2e` (builds both apps, starts a throwaway Postgres, runs Playwright in `apps/browser`). One file, without rebuilding: `apps/backend/test/with-postgres.sh bun run --cwd apps/browser e2e e2e/shell.spec.ts`. First time on a machine: `bunx --cwd apps/browser playwright install --only-shell chromium`.
- Set up a machine: `scripts/setup.sh doctor` (what is missing and what to do next, dashboard settings included), `github-app create` (creates the GitHub App from a local page through the manifest flow), `github-app --key PATH`, `env`, `prepare`. Code: `apps/backend/src/setup.ts`.
- Start: `bun run server` (`docker compose -f deploy/docker-compose.yml up -d --build --wait`)
- Logs: `docker compose -f deploy/docker-compose.yml logs -f factory`
- One acceptance check: `set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh <check>`

## Agent skills

### Issue tracker

Issues and specs live in this repo’s GitHub Issues. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: read the root `GLOSSARY.md` and relevant ADRs in `docs/adr/`. See `docs/agents/domain.md`.
