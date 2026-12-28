---
status: accepted
---

# Dashboard decisions

These decisions about the dashboard API and the browser app were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `apps/backend/src/api.ts`

- The health check (GET /healthz) listens only on the compose network; the dashboard has its own separate listener, so health is never exposed with dashboard routes.

## `apps/backend/src/dashboard.ts`

- The dashboard serves the browser app and JSON API behind GitHub App OAuth sign-in restricted to one allowed GitHub login.
- A factory's name in factory.yaml is its key in dashboard URLs and on its runs, so renaming it detaches its history.
- Recorded text (state reasons, step outcomes, errors) passes through the definition's redaction policy before it leaves the factory via the dashboard.
- A Worker sub-lane in the dashboard is named after the Worker that has the step's role.
- publicUrl is the dashboard's public origin that GitHub's OAuth flow redirects the browser back to, so it must match the App's callback configuration.
- Exactly one GitHub login may sign in to the dashboard.
- Only whether the notifier webhook is configured reaches dashboard screens, never the webhook URL itself, which is a secret.
- dashboardFromDeployment reports only the names of missing settings, never values. Needs FACTORY_PUBLIC_URL, FACTORY_DASHBOARD_LOGIN, optional GitHub web/API URLs, the App's client-id/client-secret files and a session secret of at least 32 characters.
- The dashboard's own secrets (App private key, OAuth client secret, session secret) are redacted wherever definition text is shown, even though no redaction policy lists them.
- The SPA shell file is _shell.html because TanStack Start's SPA build writes it next to the assets.
- Session and sign-in cookies use the __Host- prefix (Secure, Path=/, no Domain) so no other host can set or read them.
- safeNext allows only same-site paths after sign-in, rejecting absolute and scheme-relative URLs, backslashes and control characters to prevent open redirects.
- safeNext validates the normalised output, not only the input, because URL() collapses dot segments and '/a/..//evil.com' becomes the scheme-relative '//evil.com'.
- GitHub logins are compared case-insensitively because GitHub treats them as case-insensitive.
- The pending connect travels with the sign-in: signing in after GitHub's install page or a sync proves who owns the installations being connected.
- The dashboard listens on container port 8081, published by compose via FACTORY_DASHBOARD_PORT; the health check stays on 8080.
- The dashboard server holds only the browser app, sign-in and JSON API on its own listener; the health check stays on the internal listener, so a tunnel to this port exposes only the dashboard.
- Gate actions must carry the run's stateSeq as seen by the operator, so an action against a stale view of the wait is rejected.
- A refused revert answers 409 (revert_failed) because GitHub refused or could not take the branch reset and the run is unchanged, so the operator can retry.
- Without a repository registry service, the registry's dashboard routes answer 404 rather than erroring.
- Without a connector service, the GitHub connect-flow routes answer 404.
- Roles: the configured allowed login is the owner; any other login is a member only if its access request was approved; everyone else is refused.
- Scripts without a browser may authenticate a GET with a GitHub user token (Authorization: Bearer); GitHub identifies the user and the same owner/member rule applies, but a token never authorizes a change.
- Session and sign-in cookies share the signing secret, so a decoded session must have a string login and valid exp; a sign-in cookie value moved into the session cookie is rejected.
- The factory named in /factories/:factory is looked up live in settings.factories, so a factory the registry starts while the process runs becomes reachable without restart.
- Every response sets X-Frame-Options DENY and a strict referrer policy so no other site can frame the dashboard (its sign-out button) or learn its URLs (the OAuth code).
- beginSignIn with `connect` makes the GitHub sign-in also prove who owns the installation being connected.
- GitHub's App Setup URL arrives cross-site, so the SameSite=Strict session cookie is absent: the draft id in `state` says who started the flow, and a fresh GitHub sign-in proves the owner and that GitHub lets them access the installation.
- The sync route handles accounts where the App is already installed, for when GitHub's install page redirects to existing settings instead of the Setup URL.
- The OAuth callback rejects a sign-in cookie without a string state, because a session cookie value moved into it (same secret) would otherwise pass.
- Sign-out is a form POST protected by csrf(), which refuses one whose Origin is another site.
- All dashboard API routes use csrf(): a cross-site form POST carries the operator's cookie so its foreign Origin is refused, and a cross-site JSON POST needs a CORS preflight only this origin passes.
- finishConnect stores only the installations GitHub lists for the signed-in owner who started the draft, and the draft is single-use.
- Starting a GitHub connect or sync is owner-only; members get 403.
- Repository registry routes are owner-only; members get 403.
- Only the owner can list access requests and approve or deny each pending one.
- Transcript events are parsed from the stored, already-redacted file this response carries, so nothing unredacted reaches the browser.
- An action from a Run Thread card reaches only the run that thread is bound to.
- Rewind and Rerun name the reached step to return to; the engine refuses an unreached step as invalid.
- Creating a run thread is idempotent: a run has at most one thread, so the route returns the existing one when present.
- A Worker's tries are only the steps of its own stages, because another Worker of the same kind records the same role.
- Middleware refusals (HTTPException, e.g. csrf() on sign-out) keep their own status; other errors are logged and answer a generic 500.
- /api, /auth and /healthz paths are never pages: they answer 404 so the SPA shell never serves them.
- Retired chat pages return 404 before the SPA shell can claim them.
- The OAuth callback is publicUrl/auth/callback and must match the GitHub App's Callback URL (docs/running.md, Dashboard).
- The user's OAuth token is used once and dropped; the session never stores it.

## `apps/browser/src/components/add-factory-dialog.tsx`

- The add-factory RepositoryPicker mounts only while the dialog is open and disables query caching, so every opening reads the repository list from GitHub again instead of showing a stale one.

## `apps/browser/src/components/code.tsx`

- Code highlighting uses one lazily created Shiki highlighter on the JavaScript regex engine, avoiding WebAssembly, and loads each grammar only when a file first needs it.
- The code view injects Shiki's HTML output because Shiki escapes the source code, so no markup from a displayed file can reach the page.
- When a language grammar fails to load, the code view deliberately swallows the error and keeps showing the file as plain text.

## `apps/browser/src/components/run-thread-gate.tsx`

- Run Thread gate decisions carry the run's stateSeq as the thread displayed it, so each answer or reply decides exactly the gate the operator saw and the backend refuses it if the run has moved on.
- A Question choice button sends the choice exactly as the Worker wrote it in one click, ignoring whatever text is in the reply box.
- RunThreadGate mirrors its submit state in a ref updated synchronously, so a second click in the same tick, before React re-renders, is ignored and cannot submit twice.

## `apps/browser/src/components/run-thread-prompt.tsx`

- The Run Thread prompt card scrolls inside a fixed share of the viewport so a long request, such as a whole .feature file, cannot push the reply controls below the fold; tabIndex makes it keyboard-scrollable.

## `apps/browser/src/components/run/phases.ts`

- States the dashboard does not know are coloured by the PhaseKind the backend sends, so new core or blueprint states render sensibly without a dashboard change.

## `apps/browser/src/components/run/timeline.tsx`

- The run timeline is a hand-made swimlane, not a chart library: every row is a Lane and every stay a Bar placed as a percentage of run length, so Worker and workspace lanes can nest under a phase with the same frame.
- The time axis maps run offsets onto UTC dates from the epoch so d3's scaleUtc picks ticks at round minutes, hours and days for durations.
- A subagent's timeline bar starts at its Task call's position in the try's transcript lines and lasts the duration Claude Code recorded, falling back to the line of its answer when none is recorded.
- A timeline Marker used as a tooltip trigger receives the tooltip's handlers and ref through its trigger prop and spreads them onto its element, which the tooltip library requires.

## `apps/browser/src/components/run/transcript-view.tsx`

- Streamdown renders bold as a styled span, so the transcript view overrides strong to emit a real <strong> element that screen readers announce as strong text.
- Agent messages are rendered as Markdown, never HTML: a remark step turns raw HTML nodes into text the operator reads, so no tag reaches the page, with Streamdown's sanitizer as a second layer.
- Edit diffs replay replacements with a replacer function, not a string, because String.replace interprets $$, $& and similar patterns in a replacement string and would corrupt the new text.
- Claude Code's Read tool prefixes each line with its number for the model; the transcript view strips those prefixes to show the file as it is.

## `apps/browser/src/components/run/try-panel.tsx`

- The transcript view is lazy-loaded so its Markdown, diff and highlighting code downloads only when the Transcript tab opens, not with the run page.

## `apps/browser/src/components/run/use-transcript.ts`

- A try's transcript is stored only when the try ends, so the dashboard polls a running try's transcript every few seconds until it has ended.

## `apps/browser/src/lib/api.ts`

- runAction may name the Run Thread an action comes from; the backend then acts only on that thread's own run, so a thread cannot act on another run.

## `apps/browser/src/lib/factories.ts`

- The dashboard polls the factory list every 3 s because a registered repository's factory starts on its own, without any owner action, and should appear without a reload.

## `apps/browser/src/lib/run-action-cache.ts`

- After any run action reaches the factory, done or refused, the dashboard invalidates the run, the runs list and the originating Run Thread, because a 409 refusal means the browser's copy is stale.

## `apps/browser/src/routes/_app/factories.$factory.threads_.$threadId.tsx`

- The Run Thread's conversation pane is hidden with CSS, not unmounted, in events-only mode so the operator's unsent draft survives toggling the view.

## `apps/browser/src/routes/_app/runs.tsx`

- The filtered runs array is memoized because TanStack useReactTable requires its data prop to keep a stable identity between renders.

## `apps/browser/src/routes/_app/runs_.$runId.tsx`

- Closing the try panel moves focus back to the try's timeline bar, because the Close button unmounts with the panel and focus would otherwise be lost.

## `apps/browser/src/routes/signed-out.tsx`

- The signed-out page never signs in again on its own, because GitHub would silently let the same account straight back in.

## `apps/browser/vite.config.ts`

- The dashboard builds in TanStack Start SPA mode: it prerenders one HTML shell (dist/client/_shell.html) next to static assets, and apps/backend serves dist/client/ and answers every other dashboard path with that shell.
- vite preview binds 127.0.0.1 because the build prerenders the shell by fetching it at 127.0.0.1, and in a docker build localhost may resolve only to ::1, refusing the fetch.
