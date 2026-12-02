# Testing

Read this before adding or changing a test, or before choosing how to verify a change.

## Suites

| Suite | Command | Runs | Real | Faked |
|---|---|---|---|---|
| Backend unit and application tests (Vitest, `apps/backend/test/`) | `bun run --cwd apps/backend test` | every PR | the owned code, local `git`, the filesystem | GitHub (`FakeGitHub`), OpenSandbox (`LocalSandboxes`), Claude (`cannedAgent`), Postgres (`MemDb`) |
| Backend database tests (same files; `dbTest` blocks) | `bun run test` | every PR | the above plus a throwaway Postgres | the same unmanaged services |
| Dashboard E2E (Playwright, `apps/browser/e2e/`) | `bun run e2e` | every PR | Chromium, the built dashboard, `cmdServe`, Postgres | GitHub (`startGitHubFake`), the chat model (`fakeChatAgent`) |
| Live chat E2E (`apps/browser/e2e-live/`) | `bun run e2e:live` | before finishing a change to chat, its prompt or the agent SDK | the real Claude model | GitHub |

## Rules

- **Replace only what the factory does not own.** GitHub, OpenSandbox, Claude (and `agy`) and Slack are fake in the PR suites. Postgres, `git` and the filesystem are real in any test that proves their behavior (advisory locks, `state_seq`, transactions, pushed refs).
- **Test at the highest boundary that can expose the failure.** A step's outcome, a transition or a dashboard behavior is an application test (`world()` and `usePostgres()` in `apps/backend/test/step-harness.ts`, the Playwright suite). A parser, a policy or a formatter is a unit test.
- **Seed dashboard state through `apps/backend/test/e2e/seed.ts`.** Do not fake a run by editing the DOM.
- **Set what GitHub holds through the fake's world file.** A spec that registers repositories or changes what an installation can see starts its own factory with `Deployment` (`apps/browser/e2e/deployment.ts`) and calls `setGitHub` (`FakeWorld` in `apps/backend/test/e2e/github-fake.ts`); the fake reads the file on every request. `repositoryWrites()` lists any request that would have changed a repository. `start({ factories: false })` starts a deployment with no factory in the image, and the harness polls the registry every second, so a spec waits seconds for a registered factory to start. `alive()` and `exitCode()` show whether the process kept running (a restart exits with 75). The world also names each installation's account and its owners (`accounts`), and the fake serves GitHub's install page, the Setup URL redirect with `state` and `GET /user/installations`, so a spec can run the whole connect flow (`apps/browser/e2e/connect-github.spec.ts`).
- **Tick through a timeout.** `tick()` records a heartbeat gap above its threshold as downtime and a run's age excludes downtime, so a test that jumps the fake clock past a timeout in one step never times out. Advance the clock with `tickedHourly` (`apps/backend/test/waits-harness.ts`) before the final `tick()`.
- **Build a fixture that proves itself.** A fixture sets up one piece of state through the public API, checks that it took (an `expect` or a thrown `Fixture failed: …`), and returns the state, so a failing test never traces back to silent setup. Compose fixtures by calling a smaller one (`setupLevel2Member` calls `setupLevel1Member`). Put all `expect` statements of a test together, after its setup.
- **Keep fakes in a `fakes/` folder, one file per fake.** `apps/backend/test/fakes.ts` (943 lines) holds `FakeGitHub`, `LocalSandboxes`, `cannedAgent` and more; split it when you next add a fake.
- **Assert behavior a user or operator sees.** A model's judgment is checked by a deterministic override (the verifier's `test_command` and `tamper.ts` over an agent's "pass"; `check.run` over a grader's "easy"), not by comparing model text.

## Gates

- **Pull request** (`.github/workflows/validate.yml`): two parallel jobs. `typescript` runs `bun run check` (build, typecheck, `bun run test`, `scripts/validate.sh`, `scripts/check-core.sh`); `e2e` runs `bun run e2e`. `bun run ci` runs both in order on your machine, building once.
- **Speed:** `bun run check` runs typecheck, the tests and the definition checks in parallel after one build (`scripts/parallel.sh`). `bun run e2e` runs the Playwright suite once with one server and one database per worker (`apps/browser/playwright.config.ts`; `apps/browser/e2e/world.ts`). The seeded specs write to their worker's database, so they run in parallel across workers. Workers default to `min(8, max(4, CPU cores))`; `E2E_WORKERS` sets them. Every run starts one server per worker, even for one spec: for a quick run, set `E2E_WORKERS=2`. One spec: the command in `AGENTS.md`.
- **Shared hosts:** several checks on one machine at once (for example several agent worktrees) cause false `Test timed out` failures, and three checks at once can fill a tmpfs `/tmp` (`ENOSPC`). For each such check, set two variables: `VITEST_MAX_WORKERS=<n>` (Vitest's own variable) caps the Vitest workers of `bun run --cwd apps/backend test`, and so of `bun run test` and the test step of `bun run check`; `TMPDIR=<disk-dir>/<check-name>` moves the tests' temporary directories to a disk-backed directory of that check. Unset, Vitest uses its default (available CPUs minus one). Use a positive integer: Vitest silently ignores `abc` and `0`, so the default applies. Example for a 36-core host with three checks: `TMPDIR=/mnt/disk/check-1 VITEST_MAX_WORKERS=4 bun run check`. Four is a starting point, not a tuned value (in #201's runs it removed most but not all timeouts). Do not use these settings for a check that runs alone: it takes about twice as long (74 s against 146 s in #201). The cap does not limit the build, typecheck or lint steps. Do not raise test timeouts instead.
- **Pre-push** (`lefthook.yml`, installed by `bun install`): `bun run typecheck`, then `scripts/validate.sh` and `scripts/check-core.sh`. It takes about 30 seconds and does not run the tests, which CI runs.
- **A CI test run without `FACTORY_TEST_DATABASE_URL` fails** (`apps/backend/test/require-db-in-ci.ts`), so the database tests cannot be skipped there.
- **Before you claim a change works:** run `bun run check`, and the suite row above that matches the change if it is not in `check`. Name any row you did not run.

## Planned

- Contract suites for the rest of `MemDb` against `PgDb`. `apps/backend/test/stakes.test.ts` already runs its stakes behavior against both stores (`describe.each(STORES)`); `engine-db.test.ts` and `chat-store.test.ts` run against `PgDb` only. Extend the `STORES` pattern so step tests cannot pass against a stale in-memory copy.
- `FakeGitHub` against the `GitHub` adapter. Only the `GitHubApi` type ties them together today; `adapters.test.ts` tests each with its own assertions.
- `fakeChatAgent` against the real agent's event order. `chat-agent.test.ts` asserts the real agent's events and never imports the fake. `LIVE_CHAT_SCRIPTED=1` runs the live spec on the fake, a manual cross-check outside CI.