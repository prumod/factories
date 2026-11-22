# AGENTS.md

- Build spec: https://claude.ai/artifact/LbZyNoSqFewV899GNg9dpa. Work items: https://github.com/prumod/factory/issues.
- Verification: read `docs/agents/verification/README.md` before claiming any change works. `docs/agents/verification/scripts/acceptance.sh` is the acceptance check; do not weaken, skip or edit its checks to make them pass.
- Run and set up the factory: `docs/running.md`. Code rules: `CODING_STANDARDS.md`.

## Layout

The repo holds a generic core and prumod's factory definition. It is a set of bun workspaces: `apps/` holds the deployable apps (`apps/backend`: the core; `apps/browser`: the dashboard), `packages/` holds code that more than one app uses. The core holds nothing that belongs to one organization; `scripts/check-core.sh` fails CI if it does. The core loads every definition under `FACTORY_DEFINITIONS_DIR` (default: `definitions/` in the repo root) and runs one engine per definition in one process; the dashboard lists them all. `definitions/factory-test/` is the factory for prumod/factory-test; `definitions/cairn/` is the factory for prumod/cairn. Each definition's `name` must be unique: runs and sandboxes carry it.

Everything plugged into a factory lives in its definition directory, `definitions/<name>/`. Paths below are relative to it. Definition, in the Warp Factories `v1alpha1` layout ([warp-factory-examples](https://github.com/warpdotdev/warp-factory-examples), MIT, notice in `LICENSES/`):

| Path | Holds |
|---|---|
| `factory.yaml` | `schemaVersion`, `name`, `description`, `alias`, `repositories` (the first is the target), `agentDefaults`; plus our own settings for fix attempts, concurrency and retries, protected paths, test command, timeouts, git author, sandbox user, notifications. |
| `agents/<name>/agent.md` | One agent per step, chosen by `agentType`: FOREMAN = TRIAGE, SPEC = PLAN (optional; the FOREMAN plans without one), IMPLEMENT = IMPLEMENT, REVIEW = VERIFY, GRADER = GRADE. The body is the prompt. Agent-local skills in `agents/<name>/skills/`. |
| `automations/<name>/automation.md` | `github`/`issue_assigned` trigger (filters `repos`, `assignees`, `labels`, combined with AND: a run starts when an issue that has the label is assigned to a listed login) and the instruction the foreman receives. |
| `runners/<name>.yaml` | Sandbox image, shape, setup commands and extra `egress` hosts (toolchain registries); each maps to an OpenSandbox sandbox spec. |
| `skills/<name>/SKILL.md` | Repo-wide skills for every agent. |
| `policies/` | Core sandbox egress allowlist (hosts every factory needs), redaction patterns, agent permissions. |
| `messages/*.tsx` | Handlers for the text the factory posts: issue comments (`deliverable`, `needs-info`, `operator-answer`, `operator-retry`, `plan-approval`, `pr-opened`, `escalated`, `rejected`) and the PR body (`pr-body`). |
| `prompts/*.tsx` | Handlers for the prompt each step's agent receives (`triage-prompt`, `plan-prompt`, `implement-prompt`, `goal-round-prompt`, `verify-prompt`, `grade-prompt`; the core appends the step protocol: result file, schema), and the dashboard chat model's system prompt (`chat-prompt`; one chat serves every factory, and the definition with `chat: true` in `factory.yaml` — or the only definition — writes it). |
| `stakes/<name>.md` | Optional stakes (front matter: `check` command or criterion, `suspended`; body: the rule text) scheduled across runs. |

Templates are event handlers. When a code path needs text, the core emits an event (`cfg.emit(event, run, data)`); the handler the definition registered for it returns Markdown (JSX). Each file in `messages/` and `prompts/` default-exports `(on: On) => on("event", ({ run, factory, ... }) => <>...</>)` and may register several events; file names do not matter. The event map (`EventData` in `apps/backend/src/templates.ts`) is the contract both sides share: every payload has `run` and `factory` (the loaded definition; `chat-prompt` belongs to no run and has `factory` and `factories`, every loaded definition), plus the data that exists only at that moment (e.g. `needs-info` has `questions`, `escalated` has `reason`, prompts have `agent`). A handler's payload type follows from the event name it registers, so it can only read data its event carries. On load, every event needs exactly one handler; an unknown or repeated event, or one without a handler, stops the factory and fails `scripts/validate.sh`. Templates import components and the `On`/event types from `"factory"` (`apps/backend/src/factory.ts`); components take their data as props. The core compiles the files with esbuild; `bun run typecheck` type-checks this repo's templates (`apps/backend/tsconfig.definition.json`).

Workspaces and the rest of the core (paths relative to the repo root):

Packages are deep modules: see [packages/README.md](./packages/README.md) before adding or importing one.

| Path | Holds |
|---|---|
| `package.json` | The bun workspace root (`apps/*`, `packages/*`), the bun version, and the `build`, `typecheck`, `test` and `e2e` scripts. One `bun.lock` for every workspace. |
| `apps/backend/` | The core's workspace: `package.json` (its dependencies), `tsconfig.json`, `tsconfig.definition.json`, `vitest.config.ts`, and the directories below. |
| `apps/backend/src/` | The TypeScript core (Node 22): state machine, JSX-to-Markdown renderer and components (`template.ts`, `components.tsx`), definition template loader (`templates.ts`), step handlers, OpenSandbox and Claude Code runners, verifier checks (`tamper.ts`), git push broker, run records, health check (`api.ts`), CLI (`cli.ts`), definition validator (`validate.ts`). The dashboard's backend: `run-views.ts` (the run read model of every factory, shared by the run pages and the chat's read tools), `json.ts` (JSON body checks for the routes). The dashboard chat: `chat.ts` (the Claude agent and its read tools), `chat-routes.ts` (the history and AG-UI agent routes, behind the dashboard's sign-in), `chat-store.ts` (the history and paused approvals in Postgres). `src/adapters/`: intake (GitHub Issues) and notifier (Slack). `bun run build` compiles it to `apps/backend/dist/`. |
| `apps/backend/schemas/` | JSON Schemas for every definition file, the ticket, each step result and the run record. |
| `scripts/` | `validate.sh`, `check-core.sh`, `run-record.sh`, `sandbox-exec.sh`. |
| `deploy/` | `docker-compose.yml` and its init script and configs. `deploy/.env` holds secrets and is gitignored. |
| `apps/backend/test/` | Unit tests (vitest). `test/e2e/`: the backend the Playwright suite drives (`server.ts`: the real `serve` command with a fixture definition and fakes) and the GitHub OAuth fake. |
| `apps/browser/` | The dashboard: Vite + React + TanStack Start in SPA mode (TanStack Router and Query), ui-sdk components (`@ui-sdk/react`, themed in `src/styles.css`) with Tailwind, `lucide-react` icons, dark only. `bun run build` writes static files to `apps/browser/dist/client/`; the backend serves them (`apps/backend/src/dashboard.ts`, with sign-in and the JSON API under `/api/dashboard`). `e2e/`: the Playwright suite, the dashboard's only tests. |
| `.agents/skills/` | Skills for agents working on this repo (installed with `npx skills add`, pinned in `skills-lock.json`). Not the factory's own agent skills, which live in `definitions/<name>/skills/` and `definitions/<name>/agents/<agent>/skills/`. |
| `packages/` | Code more than one app uses. `packages/api`: the dashboard API's response types (types only, `index.d.ts`) and the dashboard chat's tool contract (`chat.js`, types in `chat.d.ts`): a runtime module the backend and browser import for the tool names, their parameters and the states each run action accepts. |

# ui-sdk
Before using ui-sdk, follow the ui-sdk skill if it is installed, and read node_modules/@ui-sdk/react/docs/llms.txt. To build a new component, also search node_modules/@ui-sdk/react/docs/core.md by heading, and read rendering.md next to it.

## Commands

- Install: `bun install` (Bun is the package manager and script runner; Node 22 runs the core, `tsc` and vitest)
- Build: `bun run build` (typecheck only: `bun run typecheck`)
- Validate the definition: `scripts/validate.sh [DIR]` (DIR defaults to `definitions/`, every definition in it; a DIR without `factory.yaml` means each subdirectory that holds one; runs `node apps/backend/dist/src/validate.js`; builds `apps/backend/dist/` when it is missing or stale)
- Check the core for organization values: `scripts/check-core.sh`
- Unit tests: `bun run test` (with a throwaway Postgres for the database tests: `apps/backend/test/with-postgres.sh bun run test`; test file paths are relative to `apps/backend`)
- Dashboard E2E tests: `bun run e2e` (builds both apps, starts a throwaway Postgres, runs Playwright in `apps/browser`). One file, without rebuilding: `apps/backend/test/with-postgres.sh bun run --cwd apps/browser e2e e2e/shell.spec.ts`. First time on a machine: `bunx --cwd apps/browser playwright install --only-shell chromium`.
- Set up a machine: `scripts/setup.sh doctor` (what is missing and what to do next, dashboard settings included), `github-app create` (creates the GitHub App from a local page through the manifest flow), `github-app --key PATH`, `env`, `prepare`. Code: `apps/backend/src/setup.ts`.
- Start: `docker compose -f deploy/docker-compose.yml up -d --build --wait`
- Logs: `docker compose -f deploy/docker-compose.yml logs -f factory`
- One acceptance check: `set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh <check>`

## Agent skills

### Issue tracker

Issues and specs live in this repo’s GitHub Issues. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: read the root `GLOSSARY.md` and relevant ADRs in `docs/adr/`. See `docs/agents/domain.md`.
