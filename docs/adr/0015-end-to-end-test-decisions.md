---
status: accepted
---

# End-to-end test decisions

These decisions about the dashboard end-to-end suite and its server, seed and GitHub fake were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `apps/backend/test/e2e/factory-folder.ts`

- The OFS end-to-end fixture folder deliberately includes a scorer, a benchmark, a webhook and an integration: features the factory loads and validates but does not run yet, so the tests prove loading such a definition does not fail.

## `apps/backend/test/e2e/github-fake.ts`

- The E2E GitHub fake serves OAuth, GET /user, App installation routes and repository tree/files from one server for both github.com and api.github.com. It rereads a world file on every request so a spec in another process can change GitHub's state, and its authorize page asks for a username so browser tests choose who signs in.
- GitHub redirects the browser to the App's Setup URL after an installation, passing installation_id and the state value it was given; the connect flow relies on this contract.
- The fake world keys repository ids by owner/name and lets two names share one id, because GitHub keeps a repository's id across renames; a repository without an entry gets a stable id derived from its name.
- The GitHub fake appends one line per mutating request (any method but GET) under /repos/ to the github-writes file, so the e2e suite can assert that registering a repository writes nothing to it.
- The fake OAuth authorize route rejects a redirect_uri that differs from the App's Callback URL because real GitHub refuses it, so tests catch a misconfigured callback.
- The fake's /app routes accept only a bearer JWT (token starting 'ey') because GitHub accepts only the App's own JWT there, so tests catch the core sending an installation or user token instead.
- The fake install page mimics GitHub: the owner picks an account, then the browser returns to the App's Setup URL with installation id and state but no OAuth code, because the App's 'Request user authorization during installation' setting is off.
- The fake's GET /user/installations authenticates with the user-to-server token from OAuth sign-in, matching GitHub, which lists only installations that signed-in user can access.
- The fake answers GET /repositories/:id with the repository's current name, as GitHub does after a rename, so the core can resolve renamed repositories by id.
- The GitHub fake records every POST/PUT/PATCH/DELETE to /repos/ in a writes file because registering must write nothing to a repository and the e2e suite asserts that file stays empty.

## `apps/backend/test/e2e/seed.ts`

- Browser e2e runs are seeded through the backend's own PgDb exactly as the engine writes them, with fixed timestamps, and the e2e server never advances them, so each test owns its runs' state and the screen shows predictable times.
- The seeder adds a succeeded try of the cause's stage before each core wait (and the stage's move when seeded straight into a wait), because the engine resumes a waiting run from the step that put it there, so a seeded wait needs that step.
- Seed.reset truncates all run tables in one TRUNCATE statement because the running server's engine opens threads for runs needing a person, and a thread opened between separate deletes would still reference a deleted run.
- Seed.bindThread inserts a raw run_threads row bypassing the app's get-or-create, so tests can prove the database's own constraints refuse invalid thread bindings.

## `apps/backend/test/e2e/server.ts`

- The Playwright suite drives the real serve command (real step and dashboard servers, real Postgres, a fixture definition); only GitHub is replaced by an HTTP fake and the Harness is scripted, so dashboard e2e exercises production code paths. playwright.config.ts starts it and sets the E2E_* variables.
- The in-memory GitHub keeps a replaceable token source that every request asks for a token, mirroring the real adapter, so token-minting behaviour is exercised in the e2e suite.
- With E2E_RUNS_DRIVEN=1 the engine drives seeded runs using sandboxes that outlive the process (durable-sandboxes fake), so a spec can restart the server on the same database and sandboxes to test re-attachment (spec #282).
- In seeded mode the e2e database reports no open runs to the engine, because the suite writes runs directly and must own their state without the engine advancing them.
- In driven mode the e2e database hides runs in E2E_HOLD_STAGE from the engine, so the engine moves a run into the held Stage and leaves its Steps for the next server after a restart.
- Each e2e server creates its own database if missing, because each Playwright worker has its own server and database and the config starts servers before anything else could create them.
- The e2e fixture definition deliberately embeds a secret token (E2E_LEAKED_TOKEN) in definition texts so the redaction specs can prove the dashboard shows it redacted.
- The fixture definition embeds the dashboard's own private key and an oversized file so specs can prove the dashboard redacts deployment secrets and refuses files over the size limit.
- The fixture definition contains a symlink to a deployment secret outside the definition so specs can prove the dashboard does not follow links out of a definition folder.
- The factory reads a separate GitHub App directory with a real signing key, because the key written into the main app directory is only a marker string that the redaction specs look for and cannot sign.
- The GitHub fake appends each minted installation id to token-installations in the data dir, so the suite can assert which installation the factory's GitHub calls used.
- The e2e server polls definitions every second instead of the default so a spec waits only seconds for a newly registered factory to start.
- The e2e GitHub lists only issues that have a seeded run, each meeting the first automation's trigger, so retries find their issue but the engine's intake never starts runs of its own; posted comments are stored in the database for the suite.
- The e2e GitHub also answers single-issue reads, because a driven run seeded after the last listing reads its own issue (spec #282).
- Fake issues are dated 2020-01-01, before every seeded run, because an assignment after a finished run would make the intake start a new run of the issue.
- The e2e GitHub drops issues whose runs a test reset removed, because otherwise the engine's intake would start new runs of them.
- The e2e server loads fixture factories at start (none with E2E_NO_FACTORIES, modelling a fresh deployment), while a fetched folder from a registered repository loads through the real loader.
- The fixture factory's repository is served in memory, while any other repository (a registered one) goes to the HTTP GitHub fake, so registration flows use real HTTP.
- In driven mode the in-memory GitHub also answers the repository itself by name and by pinned id, because the driven engine reads them when following its target repository (Engine.followTarget).
- The health-check API binds any free port on localhost, because the suite reaches only the dashboard, as a browser through a tunnel would.
- The e2e server exits immediately after a stop without waiting for running steps, mirroring the real serve entry, because the next Orchestrator re-attaches to them.

## `apps/backend/test/e2e/workers.ts`

- Each Playwright worker uses database factory_e2e_<index> on the throwaway Postgres; this helper lives under test/ because only there does the core check allow reading FACTORY_TEST_DATABASE_URL.

## `apps/browser/e2e/connect-github.spec.ts`

- When the owner returns from installing the GitHub App, the dashboard re-checks who returned by sending them through GitHub sign-in, and only connects the installation for the signed-in owner.
- A GitHub connection draft is single-use: the factory deletes it as soon as the owner returns from GitHub, whether or not the connection succeeds, so replaying the same return URL finds nothing.

## `apps/browser/e2e/contrast-page.ts`

- The E2E contrast measurement code runs inside the page via page.evaluate and must stay self-contained (no imports or outer references) so Playwright can serialise it; it blends translucent colours over what is really behind them.
- The contrast checker parses any CSS colour to sRGB plus alpha by drawing it on a 1x1 canvas over black and over white and comparing the two pixels, which recovers the alpha that getComputedStyle formats hide.
- The contrast checker walks parents across open shadow roots (to the host element), so a web component's shadow DOM is measured exactly like light DOM.
- The contrast checker computes what shows behind an element from its ancestors' fills (and its own when measuring edges); striped or multi-stop backgrounds count at their worst colour.
- The contrast checker exempts inactive components (aria-disabled or :disabled) because WCAG 1.4.3 and 1.4.11 exempt them.
- The contrast checker requires a control's border or fill to reach 3:1 against its surroundings; a control drawing neither is skipped because it is identified by its label text, which the text check covers.
- The contrast checker ignores a control's background fill in hover mode: a pointer hover fill only helps and is not state a person needs to tell controls apart, so only the rest-state fill counts.

## `apps/browser/e2e/contrast.spec.ts`

- Every built dashboard screen is checked for colour contrast in the browser (issue #40): text 4.5:1, large text 3:1, control edges, state fills, icons and focus rings 3:1, translucent colours blended, disabled components exempt as in WCAG.
- The contrast spec leaves the pointer in place for screens whose subject opens on hover (the run tooltip), so moving the pointer to test hover states does not close what is being measured.

## `apps/browser/e2e/definition-folder-link.spec.ts`

- To assert the definition page shows no folder link, the test first waits for the Factory version row, which renders only once the definition has loaded, so the absence is not checked before the page decided it.

## `apps/browser/e2e/deployment-harness.spec.ts`

- The harness test forces a signal death by calling Deployment.terminate with a 0 ms grace: the factory cannot exit in time, so terminate sends SIGKILL and throws, and the factory then ends by that signal.

## `apps/browser/e2e/deployment.ts`

- The E2E harness checks a child process's exitCode and signalCode instead of relying on the 'exit' event, because an 'exit' event emitted before a listener was attached is never seen again.
- The E2E Deployment starts the real serve command on a probed free port because the server must know its public URL before listening; another process can take that port first (#238), the server then exits on EADDRINUSE, and start retries with a new port up to PORT_ATTEMPTS times.
- A runs-driven E2E deployment keeps its sandboxes under its own data directory, outside the server process, so they outlive a server restart and a second server can re-attach to agents in them.
- E2E specs wait until an agent is running and its step has recorded the command id before restarting the Orchestrator, because only then does the server wait on it and a restarted Orchestrator re-attach to it.
- Deployment.terminate sends a signal and, if the factory does not end within the grace period, SIGKILLs it and throws; the process still belongs to the deployment so close() always ends it and its agents.
- The E2E GitHub fake re-reads its world JSON file on every request, so a spec changes what GitHub holds mid-test just by rewriting the file, without restarting the fake.
- E2E teardown kills the deployment's agents explicitly because stopping the server deliberately leaves its agents running (a later Orchestrator re-attaches to them).

## `apps/browser/e2e/factory-start.spec.ts`

- The factory-start spec proves registration needs no restart by checking the same server process is alive and another factory's running step was not interrupted.
- When a registered factory's definition folder becomes invalid, the dashboard shows the invalid configuration while the factory keeps running on its last good commit, without a restart.

## `apps/browser/e2e/global-setup.ts`

- E2E global setup removes data directories at Playwright process exit, after web servers stop so none writes into a removed directory; it removes every existing worker directory because --workers=1 still starts one server per configured worker, and only under the system temp directory.

## `apps/browser/e2e/not-running-yet.spec.ts`

- Definition features the factory loads but does not run yet (#331: scorer, benchmark, webhook, integrations) are badged wherever the dashboard lists them, so users do not assume they take effect.

## `apps/browser/e2e/orchestrator-restart.spec.ts`

- An Orchestrator restart mid-step (spec #282, #287) must re-attach to the agent: sandboxes and agent processes outlive the server, and a new server on the same database finishes the step as the same try, its Summary showing the re-attach.
- After an Orchestrator restart re-attaches to a running agent, the step keeps the same step row and try: no second try is created and the step is not marked interrupted.

## `apps/browser/e2e/redaction.spec.ts`

- Nothing the dashboard sends may contain a token planted in the definition or any deployment secret: GitHub App private key, client secret, session secret, Slack webhook and secret environment values.
- The dashboard refuses to show definition files that are symlinks pointing out of the definition folder or exceed the size limit.
- The redaction policy file itself is shown unredacted in the dashboard: its patterns are the policy's own text, not secrets.
- The Definition-screen redaction test gets a 120 s timeout because it does one full page load per definition file, which exceeds the default 30 s on a loaded CI runner.

## `apps/browser/e2e/register-repository.spec.ts`

- The sidebar's Add a factory button is hidden until hover or focus but stays in tab order right after the Runs link, becoming visible on keyboard focus so keyboard users can reach it.
- The Add a factory dialog fetches the repository list from GitHub each time it opens, so a repository the owner stops allowing on the GitHub App disappears the next time.

## `apps/browser/e2e/run-branch-revert.spec.ts`

- Run branch revert E2E tests run serially because the runs share one worker database and one worker git remote.

## `apps/browser/e2e/run-lanes.spec.ts`

- The run-lanes E2E tests run serially because every test in the file seeds runs into one shared worker database; parallel tests would see each other's runs.

## `apps/browser/e2e/run-nested-stages.spec.ts`

- The nested-stages E2E tests run serially because the runs share one worker database and one worker git remote.

## `apps/browser/e2e/run-page.spec.ts`

- The run-page E2E tests run serially because every test in the file seeds runs into one shared worker database; parallel tests would see each other's runs.
- The dashboard renders times in the viewer's zone and locale, so the run-page E2E suite pins timezone UTC and locale en-US to make expected time text deterministic.
- The run timeline places wait phases such as AWAIT_ANSWER, which the blueprint gives no fixed order, at the point where the run first entered them, after the stage that asked.

## `apps/browser/e2e/run-rewind-rerun.spec.ts`

- The rewind/rerun E2E tests run serially because every test in the file seeds runs into one shared worker database.
- A sign-in awaiting owner approval creates no session; after the owner approves a member on the Access page, the member must sign in again to get one.

## `apps/browser/e2e/run-thread-questions.spec.ts`

- The run-thread question E2E suite owns run state through seed.ts and the engine never runs steps, so the Worker's route-back after an answer is seeded; the engine's own question round trip is covered by question-waits.test.ts.
- The run-thread-questions E2E tests run serially because every test in the file seeds runs into one shared worker database; parallel tests would see each other's runs.

## `apps/browser/e2e/run-threads-attention.spec.ts`

- The run-threads-attention E2E tests run serially because every test in the file seeds runs into one shared worker database; parallel tests would see each other's runs.

## `apps/browser/e2e/run-threads.spec.ts`

- The run-threads E2E tests run serially because every test in the file seeds runs into one shared worker database; parallel tests would see each other's runs.

## `apps/browser/e2e/run-transcript.spec.ts`

- The run-transcript E2E tests run serially because every test in the file seeds runs into one shared worker database; parallel tests would see each other's runs.
- Claude Code prefixes Read tool results with line numbers for the model; the transcript view strips them and shows the file contents as they are.

## `apps/browser/e2e/runs.spec.ts`

- The runs list E2E tests run serially because every test in the file seeds runs into one shared worker database; parallel tests would see each other's runs.

## `apps/browser/e2e/screens.ts`

- The screens fixture seeds runs from a fixed START timestamp rather than the current time, so screenshots taken at different times show identical times.

## `apps/browser/e2e/transcripts.ts`

- Fixture transcripts mimic Claude Code 2.1.x `claude -p --output-format stream-json --verbose` output as steps store it: one assistant line per content block sharing message.id, tool results in user lines paired by tool_use_id, parent_tool_use_id on subagent lines, a final result line.

## `apps/browser/e2e/worker-git.ts`

- assertLocalRemote refuses any git remote that is not a bare repository under os.tmpdir(), so no E2E spec can push to a URL, to origin or over the network.

## `apps/browser/e2e/world.ts`

- Every E2E server's TMPDIR is created up front inside DATA_DIR because servers write temp files while modules load; global-setup.ts removes it with DATA_DIR since Playwright SIGKILLs servers, which cannot clean up themselves.
- Each Playwright worker runs its seeded specs against its own server, database and data directory (indexed by TEST_PARALLEL_INDEX), so workers share no state.

## `apps/browser/playwright.config.ts`

- On CI, runners share one host with each other and the factory (docs/running.md, CI runner host), so Playwright's expect timeout is raised from 5 s to 15 s there, matching apps/backend/vitest.config.ts.
- The seeded Playwright project runs each file's tests one at a time on one worker, because they share that worker's database and each test starts from an empty one; unseeded specs run fully parallel against the main server.
