# Testing

Read this before adding or changing a test, or before choosing how to verify a change.

## Suites

| Suite | Command | Runs | Real | Faked |
|---|---|---|---|---|
| Backend unit and application tests (Vitest, `apps/backend/test/`) | `bun run --cwd apps/backend test` | every PR | the owned code, local `git`, the filesystem | GitHub (`FakeGitHub`), OpenSandbox (`LocalSandboxes`), Claude (`cannedAgent`), Postgres (`MemDb`) |
| Backend database tests (same files; `dbTest` blocks) | `bun run test` | every PR | the above plus a throwaway Postgres | the same unmanaged services |
| Dashboard E2E (Playwright, `apps/browser/e2e/`) | `bun run e2e` | every PR | Chromium, the built dashboard, `cmdServe`, Postgres | GitHub (`startGitHubFake`), the Harness |

In this repository's factory, the Runner installs Bun and `factory-test-initdb` (a link to PostgreSQL 16's `initdb`) outside the checkout. Both `bun run test` and direct `bun run --cwd apps/backend test <file>` commands run with a throwaway database. The latter reuses a supplied `FACTORY_TEST_DATABASE_URL`. CI still fails if the tests start without a database.

## Rules

- **Replace only what the factory does not own.** GitHub, OpenSandbox, Claude (and `agy`) and Slack are fake in the PR suites. Postgres, `git` and the filesystem are real in any test that proves their behavior (advisory locks, `state_seq`, transactions, pushed refs).
- **Test at the highest boundary that can expose the failure.** A step's outcome, a move or a dashboard behavior is an application test (`world()` and `usePostgres()` in `apps/backend/test/step-harness.ts`, the Playwright suite). A parser, a policy or a formatter is a unit test.
- **Seed dashboard state through `apps/backend/test/e2e/seed.ts`.** Do not fake a run by editing the DOM.
- **Set what GitHub holds through the fake's world file.** A spec that registers repositories or changes what an installation can see starts its own factory with `Deployment` (`apps/browser/e2e/deployment.ts`) and calls `setGitHub` (`FakeWorld` in `apps/backend/test/e2e/github-fake.ts`); the fake reads the file on every request. `repositoryWrites()` lists any request that would have changed a repository. `start({ factories: false })` starts a deployment with no factory in the image, and the harness polls the registry every second, so a spec waits seconds for a registered factory to start. `alive()` and `exitCode()` show whether the process kept running (a restart exits with 75). The world also names each installation's account and its owners (`accounts`), and the fake serves GitHub's install page, the Setup URL redirect with `state` and `GET /user/installations`, so a spec can run the whole connect flow (`apps/browser/e2e/connect-github.spec.ts`).
- **Tick through a timeout.** `tick()` records a heartbeat gap above its threshold as downtime and a run's age excludes downtime, so a test that jumps the fake clock past a timeout in one step never times out. Advance the clock with `tickedHourly` (`apps/backend/test/waits-harness.ts`) before the final `tick()`.
- **Restart the server with its sandboxes alive.** A spec that stops the server mid-step and starts a new one on the same database starts it with `Deployment.start({ runsDriven: true })` (`apps/browser/e2e/deployment.ts`): the engine drives the runs the spec seeds, and the sandboxes are `DurableSandboxes` (`apps/backend/test/fakes/durable-sandboxes.ts`), a folder of sandboxes whose agent is a process of its own that a stopped server leaves running. Each agent is a background command whose status the folder keeps, so the next server reads it. `agentResult(skill, result)` sets what the agent leaves, `agentWorking()` says when an agent runs and its step has recorded its command id (stop the server only then, or the new one interrupts the step), `releaseAgents()` lets it finish, `terminate("SIGTERM" | "SIGKILL")` stops the server and returns how it ended (`apps/browser/e2e/orchestrator-restart.spec.ts`). `LocalSandboxes` keeps its agent in the test's own process and cannot do this.
- **Keep a fake clock in whole milliseconds.** A wait for an agent sleeps whatever is left of a step's time, which can be 1e-13 s, and a fake clock in fractional milliseconds cannot move by that much: the wait never ends, and since a fake sleep never yields to the event loop, no test timeout stops it. `WaitingClock` (`apps/backend/test/fakes/waiting-clock.ts`) moves at least 1 ms per sleep, as a real timer does.
- **Build a fixture that proves itself.** A fixture sets up one piece of state through the public API, checks that it took (an `expect` or a thrown `Fixture failed: …`), and returns the state, so a failing test never traces back to silent setup. Compose fixtures by calling a smaller one (`setupLevel2Member` calls `setupLevel1Member`). Put all `expect` statements of a test together, after its setup.
- **Keep fakes in a `fakes/` folder, one file per fake.** `apps/backend/test/fakes/local-sandboxes.ts` holds `LocalSandboxes` (the fake OpenSandbox); `apps/backend/test/fakes.ts` still holds `FakeGitHub`, `cannedAgent`, `MemDb` and more; move one into `fakes/` when you next change it.
- **Keep the spec conformance corpus pinned and exact.** `apps/backend/test/corpus/` vendors the sources by commit (nothing is fetched in a test), and `corpus/outcomes.ts` names what each definition does: it loads, or it is rejected with one exact reason from #326. A reason that changes, for example when a recorded limitation lifts, fails `ofs-corpus.test.ts` until the table is updated in the same change. A new MUST or a new spec feature gets a row in `ofs-conformance.test.ts` with its exact error. A row marked `deferred` (M8, M11, M12 today) asserts the rejection of an unsupported feature (decision 13) that fires before its rule can be exercised: it proves the ban, not the rule, and the test lists it.
- **Assert behavior a user or operator sees.** A model's judgment is checked by a deterministic override (the verifier's `test_command` and `tamper.ts` over an agent's "pass"; `check.run` over a grader's "easy"), not by comparing model text.

## Gates

- **Pull request** (`.github/workflows/validate.yml`): two parallel jobs. `typescript` runs `bun run check` (build, typecheck, `bun run test`, `scripts/validate.sh`, `scripts/check-core.sh`); `e2e` runs `bun run e2e`. `bun run ci` runs both in order on your machine, building once.
- **Speed:** `bun run check` runs typecheck, the tests and the definition checks in parallel after one build (`scripts/parallel.sh`). `bun run e2e` runs the Playwright suite once with one server and one database per worker (`apps/browser/playwright.config.ts`; `apps/browser/e2e/world.ts`). The seeded specs write to their worker's database, so they run in parallel across workers. Workers default to `min(8, max(4, CPU cores))`; `E2E_WORKERS` sets them. Every run starts one server per worker, even for one spec: for a quick run, set `E2E_WORKERS=2`. One spec: the command in `AGENTS.md`.
- **Pre-push** (`lefthook.yml`, installed by `bun install`): `bun run typecheck`, then `scripts/validate.sh` and `scripts/check-core.sh`. It takes about 30 seconds and does not run the tests, which CI runs.
- **A CI test run without `FACTORY_TEST_DATABASE_URL` fails** (`apps/backend/test/require-db-in-ci.ts`), so the database tests cannot be skipped there.
- **Before you claim a change works:** run `bun run check`, and the suite row above that matches the change if it is not in `check`. Name any row you did not run.

## Planned

- Contract suites for the rest of `MemDb` against `PgDb`. Stakes run against both stores in `apps/backend/test/stakes.test.ts`. Extend that pattern so step tests cannot pass against a stale in-memory copy.

- Contract suites for the rest of `MemDb` against `PgDb`. `apps/backend/test/stakes.test.ts` already runs its stakes behavior against both stores (`describe.each(STORES)`); `engine-db.test.ts` runs against `PgDb` only. Extend the `STORES` pattern so step tests cannot pass against a stale in-memory copy.
- `FakeGitHub` against the `GitHub` adapter. Only the `GitHubApi` type ties them together today; `adapters.test.ts` tests each with its own assertions.
