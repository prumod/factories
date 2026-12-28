---
status: accepted
---

# GitHub, intake and setup decisions

These decisions about the GitHub adapter, intake, notifications, the GitHub App, setup and the command line were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `apps/backend/src/adapters/automations.ts`

- automationIntake combines sources in order: schedule intake, then extra sources such as the Board, then one GitHub intake that catches every remaining ref. Schedule grace is two poll intervals (at least DEFAULT_GRACE_S), so a slow poll never skips a firing.

## `apps/backend/src/adapters/github.ts`

- Reconciliation reads of a possibly landed GitHub write (comment or incident issue) start 60 seconds before the first attempt, because GitHub's clock and the orchestrator's clock may differ.
- GitHub rejects issue comments longer than 65,536 characters, so the adapter caps comment and issue bodies at that limit.
- An over-long comment body is cut to GitHub's limit with a visible note saying it was cut, and the factory's marker footer always stays last, because the footer at the end identifies the factory's own comments.
- Only 400, 404, 410, 413 and 422 make a GitHub comment write fail for good. A 401 or 403 stays retryable because the installation token is fetched again on each attempt.
- GitHub throttles with a 422 as well as a 403 or 429; a 422 whose message mentions rate limits or abuse detection is treated as throttling and stays retryable.
- Classifying a GitHub error reads only the response's top-level `message` (else the whole text), because quoted values in `errors` echo user input and are not GitHub's own words.
- When the reconciliation lookup of a retried GitHub write fails, the write's outcome is unknown: the lookup failure propagates as-is and is never treated as the write being refused.
- A GitHub write whose failure can be ambiguous takes a `landed` lookup run before each retry; if the write already landed, its response is returned instead of applying the write twice.
- The GitHub REST client never puts the token in logs or errors: transport failures report only the error's name, never its message or the request headers.
- When the final retry of a GitHub request throws, the client still runs the `landed` lookup before failing, because that last attempt may have applied the write.
- An issue_assigned trigger fires at its latest qualifying assignment (targeted assignee, allowed actor), provided the issue carries a listed label at the end of the timeline; label and assignment may come in either order. An empty inclusion list is a wildcard.
- An issue_labeled trigger fires at the latest addition, by an allowed person, of a listed label the issue still carries. A trigger without listed labels accepts any non-excluded label.
- GitHub trigger logins (assignees, authors, exclusions) are compared case-insensitively, because GitHub logins are case-insensitive; labels are compared exactly.
- GitHub triggers follow Warp's `skip_bots` semantics: `all` (the default) ignores what bots did; `none` lets a bot's assignment or labeling match.
- GitHub intake reads at most 1000 rows per listing or timeline (GitHub pages hold 100). Past the cap a poll sees only the oldest rows, so reaching it is logged as a warning rather than paging without bound.
- issue_comment and pr_comment triggers only consider comments from the last 24 hours: comments are events, not state, so only recent ones start a run.
- GitHub intake: trigger filters combine with AND; an issue is handled by the first matching trigger in order; the ticket carries the matching event's time (assigned_at) so a later event after a finished run starts a new run. Comment triggers ignore the factory's own comments.
- The GitHub intake reads its repository by pinned id when one is known, so a renamed repository is followed and a different repository that later took the old name is never read; later calls use GitHub's current name.
- identify() resolves a name through GitHub, because a renamed repository keeps answering to its old name until another repository takes it.
- A comment is the factory's only when its body ends with the factory footer (footerKey); a marker quoted or copied inside a person's comment does not count.
- A GitHub trigger's candidate issues come from one server-side search per value of its first non-empty list (assignees, else labels, per trigger kind); a trigger naming neither lists every open issue and checks each timeline.
- Assignment and labeling triggers reread each candidate issue's timeline on every poll, so a reassignment or re-added label after a finished run starts a new run.
- A GitHub comment or issue belongs to the factory for a key only when a Bot authored it and its body ends with that key's footer; a person's text quoting or copying the marker does not.
- Reconciling a posted comment lists only comments changed since the call began (minus a clock margin), so a long thread's page cap cannot hide a comment that just landed.
- GitHub's comment `since` filter returns every comment updated since, so edited older comments appear in the reconciliation listing too; matching by Bot author and footer key handles that.
- Posting a comment is reported as rejected (CommentRejectedError) only from the POST's own answer; a failed reconciliation lookup propagates its original error instead.
- Incident issues are idempotent per key: an issue is the factory's when a Bot opened it and its body ends with the key's footer, so a redelivered incident finds its issue and never opens a second.
- Looking up an existing incident issue lists issues changed since the incident's first attempt minus a clock margin, because an issue opened for the key cannot be older than that.
- Incident resolution uses GraphQL, because the REST timeline shows no closer on a `closed` event while GraphQL's ClosedEvent names the closing pull request or commit.
- contains() calls the compare API with per_page=1&page=2, which returns the comparison status without the commit list and file diffs that can run to megabytes.
- A commit is contained in a revision when GitHub's compare status is `ahead` (revision has the commit and more) or `identical`.

## `apps/backend/src/adapters/intake.ts`

- Every factory comment ends with an invisible `<!-- factory:KEY -->` marker holding an idempotency key so a restarted run knows what it already posted; only the final (footer) marker counts because quoted text may contain markers.
- Comments from bot accounts (GitHub user type Bot) are not a person's and never answer a gate.
- Operator comments written through the dashboard are also posted on the issue as marked factory comments, but agents must read them as a person's words, so from_factory is false; their id is the posted comment's idempotency key.
- withOperatorComments merges stored operator comments into a freshly read ticket and drops the source's copy by marker key, so a just-posted comment need not appear in the source listing and is never read twice.
- Repositories are identified by GitHub's numeric id, which survives renames; the name is only the current display name.
- IntakeAdapter.poll returns open tickets matching a trigger oldest first, each paired with its automation; the engine relies on that order to start runs first-come.
- IntakeAdapter.comment posts at most once per idempotency key and returns the URL of the existing or new comment, so retries and restarts never duplicate comments.
- IntakeAdapter.repository(pinned) resolves the repository by the id recorded when the factory first read it, so a rename follows the same repository and another repository taking the old name is ignored; later poll/get/comment use that resolved name.

## `apps/backend/src/adapters/notify.ts`

- Notifier.notify must throw on delivery failure so callers can record or retry a notification that never reached people.
- Slack rejects a section block whose text exceeds 3000 characters with HTTP 400 invalid_blocks, so notification text is cut to SLACK_BLOCK_TEXT_LIMIT.
- cutSlackText cuts by code points and drops a trailing unfinished entity (&am) or link (<https://…|Run) so Slack never parses a half-written piece as markup.
- SlackNotifier.notify receives message already as Slack markup: the engine escapes person- and model-written text and builds links, so the notifier must not escape again.
- The Slack webhook URL is a secret, so a failed webhook request reports only the error type, never its message or cause, which may contain the URL.

## `apps/backend/src/cli.ts`

- A bad command line raises UsageError: the message and usage go to stderr and the process exits with code 2, matching argparse's convention that scripts and Docker may depend on.
- The health check listens on port 8080 on the internal compose network only, while the dashboard has its own published listener on 8081, keeping health separate from dashboard exposure.
- The dashboard runs on its own listener (port 8081, the published one), separate from the internal health check on 8080.
- The image's definitions folder loads exactly as before with its errors; when the repository registry is on, the folder may hold no factory because registered repositories bring them. Dashboard settings are derived at start so an unbuildable dashboard fails the start.
- serve exits with code 75 when a new definition is recorded so Docker restarts the container, which then loads the new config.
- SHUTDOWN_PUSH_WAIT_MS is 25 s because compose's stop_grace_period gives the Orchestrator 60 s; the rest covers closing the database and Docker's own work. Keep it well under that grace period.
- After serve returns because of a signal or a new definition, the process exits immediately without waiting for running steps; the next Orchestrator re-attaches to them (ADR 0005). A second signal ends the process at once.
- The first SIGTERM/SIGINT requests a clean stop; a second signal of either kind exits immediately, because a shutdown still waiting on a push must not hold up an operator's second signal.
- One engine per factory: each polls its own repo and drives its own runs, sharing database, GitHub App, sandboxes and notifier; a registered repository's engine uses the token of the connection that holds it.
- Every started engine's push broker is tracked so shutdown waits until none holds a push lock or awaits a step's end.
- engineFor only builds an engine and its push broker; startEngine starts it. A dry run (validating a changed definition) builds without starting.
- The live list of running factories grows when the registry starts one; the dashboard and operator actions read it live rather than a startup snapshot.
- Each registered repository has a watch; a new commit of any of them restarts the factory so the new definition loads.
- The dashboard starts listening only after every engine has recovered, so an operator action cannot start a step beside a re-attached one; each action goes to the engine of the run's factory.
- Shutdown order: close the dashboard so no new Owner action reaches engines, then let an in-progress push finish. Running agents are not waited for; the next Orchestrator re-attaches to them (ADR 0005).
- Shutdown waits at most SHUTDOWN_PUSH_WAIT_MS in total until all push brokers are idle at the same moment (no push lock held, no pushed step awaited), then exits anyway with a warning.
- Only serve installs shutdown-signal handlers so SIGTERM/SIGINT finish an in-progress push and close the database; other commands keep default Ctrl-C behaviour.
- On a fatal error the CLI exits immediately because a still-running step would otherwise keep the process alive until Docker's SIGKILL.

## `apps/backend/src/connections.ts`

- Looking up a GitHub installation's account name is best-effort: a failed lookup returns null and never stops a start or a connect.
- On first start with no stored connection, the installation-id file is imported once as the first connection; an account-name lookup failure leaves the name unset rather than failing the start.
- Without a connection, the token source fails every GitHub call with an explanatory error rather than failing at construction, so the factory still starts.
- The database opens, migrates and imports the installation-id file lazily on first use of the store or token, so a start refused earlier never touches the database.
- An owner has 15 minutes on GitHub's install page before the connect draft expires.
- The install URL's only value is the draft's opaque id passed as GitHub `state`, so no owner data travels through GitHub; start rejects when GitHub cannot name the App.
- startSync handles accounts where the App is already installed: it keeps a draft and returns a local URL that syncs the owner's existing installations instead of sending them to GitHub's install page.
- Completing a connection keeps an already-stored installation's row instead of replacing it, then deletes the draft.

## `apps/backend/src/deployment-secrets.ts`

- Secrets held by the deployment itself (the Claude gateway token and the agy OAuth token file) are always added to the redactor as extra values, so no factory definition's redaction policy can drop them.
- Deployment secrets are redacted both raw and in their JSON-escaped form (e.g. PEM newlines as \n), because transcripts hold values inside JSON strings, where the raw form would not match.
- The agy OAuth token file is redacted as a whole text, and when it parses as JSON every scalar value at any depth is also redacted, except values under known metadata keys (type, uri, url, endpoint, expiry). When unsure whether a value is secret, it is redacted.

## `apps/backend/src/github-app.ts`

- The factory acts on GitHub as an installed GitHub App; installation tokens expire after an hour, and @octokit/auth-app caches and refreshes them before expiry.
- Token access is a function returning a currently valid token, called on every GitHub request and git push, so expiring installation tokens never go stale.
- The GitHub App's settings are read from a read-only mount at /run/factory-github-app (deploy/docker-compose.yml), keeping the key out of the environment and image.
- The private key file is read untrimmed, because trimming would drop the PEM's final newline.
- App credentials come from a directory (app-id, installation-id, private-key.pem) rather than environment variables, because the core reads only deployment secrets from the environment (enforced by scripts/check-core.sh).
- The request option is omitted when absent because createAppAuth merges options over its default client, and an explicit undefined would replace the default client with nothing.
- Installation listings use page size 100 because that is GitHub's largest allowed page, minimising requests.

## `apps/backend/src/gitops.ts`

- Agents never receive the GitHub token: the orchestrator clones, hands the sandbox a tarball, takes commits back as a git bundle, checks policy and is the only GitHub writer, pushing only under the branch prefix, never to base, refusing protected-path changes.
- Run branches are factory/issue-<n>-<slug>-<run id suffix> (plus -evidence twins) and are the only branches the push broker writes; including the run id keeps two runs for one issue off each other's branch.
- Factory-side git gets the token only via an HTTP extraheader scoped to github.com, never in a URL or config file, and git prompting is disabled.
- Git error messages keep only the last 400 characters of stderr as defence in depth, even though git never echoes the auth extraheader.
- Checking out the work branch records the remote head seen at that moment, and every later push is leased to it so concurrent human pushes are never overwritten.
- Changed-file listing reports a rename as also deleting its old path, so moving a protected file away is caught by the protected-path check.
- git diff --name-status runs with -z because otherwise Git quotes paths containing tabs, newlines or non-ASCII bytes, which would break path policy checks.
- Pushes are force-pushes leased to the remote head observed at checkout; if a person pushed since, git refuses and nothing is overwritten.
- A newly advanced base is merged without a checkout so repository hooks never run on the orchestrator; merge conflicts stop delivery.
- A Revert target (a sha, or the base branch when none) must pass the same push policy as any push (branch prefix, protected paths) before it is used, and nothing local changes during the check.
- Before a Revert, the remote branch must still be at the expected head, so a person's commit pushed meanwhile is not rewritten away.
- Evidence files are published on an orphan <branch>-evidence branch with a push leased to the evidence head read just before, so a concurrent commit makes git refuse instead of being overwritten.

## `apps/backend/src/matcher.ts`

- Filter keys take a list (shorthand for in) or {in, not_in}; empty matchers restrict nothing. GitHub logins and owner/repo names are case-insensitive, so those fields are matched with values lower-cased on both sides.

## `apps/backend/src/mentions.ts`

- A mention is an @ (literal or HTML reference &#64;, &#x40;, &commat; that Markdown decodes) not preceded by a letter or digit, so email addresses stay whole while encoded mentions cannot slip through.
- Text bound for the code host has every mention defused, even inside code spans, by inserting a zero-width joiner after the @; truncation must happen before neutralising, never after, or a cut could re-expose a mention.

## `apps/backend/src/merge-checks.ts`

- Merge evidence checks are published under the factory installation's identity, which GitHub enforces; checks from any other App are never accepted as evidence.

## `apps/backend/src/merge.ts`

- Review decisions take each reviewer's latest decisive review, relying on GitHub returning reviews chronologically; comment-only reviews do not revoke an earlier approval or change request.
- A merge step first reconciles with any previous merge attempt before touching the branch, because GitHub may already have merged and deleted the branch.
- When base advanced, only the run branch is updated, under a lease and push fence; an old verdict cannot authorize the resulting merge commit, so it must be re-verified.
- Root delivery merge always requires a bound passing verdict with a clean tamper check, even when the required evidence list is explicitly empty.
- A transport retry of the merge PUT cannot reuse the authorization: on uncertainty the code re-reads the PR and, if not merged, fails so reconciliation or a fresh Step decides.

## `apps/backend/src/secrets-compare.ts`

- Tokens and OAuth states are compared with sameSecret, a constant-time comparison (timingSafeEqual) for equal lengths that treats different lengths as unequal, mirroring Python's hmac.compare_digest, to avoid timing leaks.

## `apps/backend/src/setup.ts`

- Host setup commands (doctor, github-app, github-app create, env, prepare) run on the host, not in the factory container, started by scripts/setup.sh; organization values come from the definition, no command prints a secret, and exit codes are 0 ok, 1 check/step failed, 2 bad arguments.
- The GitHub App's required permissions are derived from the calls the core makes; Metadata read is implicit and dashboard sign-in (GET /user with a user token) needs no app permission.
- The GitHub App needs contents: write because the core fetches and pushes factory/ branches over HTTPS with the installation token.
- The GitHub App needs issues: write for issue intake (listing issues, events, comments), commenting on the issue, and labelling the PR.
- The GitHub App needs pull_requests: write to find, open and update the factory's pull request.
- The GitHub App is expected to live on the account that owns the factories' target repositories; setup requires a single owner across all definitions.
- github-app create stores the App id and key but not an installation id, because installing the App is a manual step afterwards; doctor recognises that state and guides the user to install.
- The dashboard public origin must be https, except loopback hosts for local use, because the session cookie is Secure and browsers send it only over https or to loopback.
- Dashboard settings checks never fail doctor because the dashboard is optional; each missing setting reports its own next step instead.
- Doctor inspects the secrets volume before running a container against it, because docker run -v would silently create a missing volume; the stack's init service is what generates the dashboard session secret.
- When matching a private key to its GitHub App, setup treats GitHub's 401 as 'this App is not the key's' and keeps trying other installations; every other error is recorded as a real failure.
- GitHub's web and API base URLs come from environment variables so tests can point setup at a fake GitHub; the dashboard reads the same variables, so both must change together.
- The GitHub App settings directory holds app-id, installation-id, private-key.pem (used by github-app.ts) and client-id, client-secret (used by the dashboard's OAuth); setup writes all five as one set.
- setup refuses to write App files into a directory that is a symbolic link (never follow links into secret storage) and replaces an existing App only when --force is given.
- App files are replaced atomically as a set: each is staged as .<name>.new with mode 600 and renamed only after all are written, so a failure leaves old files intact; the old installation-id is removed because it belongs to the previous App.
- Staged App secret files are opened with the wx flag so setup never writes through an existing file or symbolic link planted at the temporary path.
- github-app create uses GitHub's App manifest flow: a local page posts the manifest to GitHub, GitHub redirects the browser back with a code, and the code is exchanged for the App's id, private key and OAuth client.
- After the final response the local manifest server stops listening and, once the response is sent, closes all connections, because the browser's keep-alive socket would otherwise keep the command from exiting.
- The local manifest server rejects requests whose Host header is not 127.0.0.1:<port>, defending against DNS rebinding, where a web page whose name resolves to 127.0.0.1 could reach the port with its own Host.
- The App manifest disables webhooks because the factory polls GitHub; GitHub requires hook_attributes.url and defaults active to true, so the manifest sets url to the public URL and active to false.
- GitHub's manifest parameters require hook_attributes.url and default active to true, so a disabled webhook still needs a URL plus an explicit active:false.
- The /created callback accepts only requests carrying the random state the local page sent to GitHub, compared in constant time, as CSRF protection per GitHub's manifest flow docs.
- A manifest code can be exchanged only once and within an hour (GitHub constraint), so setup guards the exchange with an in-progress flag and answers concurrent callbacks with 409.
- Setup re-checks the App directory refusal after GitHub's answer, because files may have appeared while the browser page was open; a late conflict aborts before storing anything.
- Any failure after starting the manifest code exchange ends the command with exit 1 instead of retrying, because GitHub's code cannot be exchanged twice.
- prepare creates routing labels with gh label create --force, which updates an existing label, so running prepare again is idempotent.
- Host setup loads definitions only from FACTORY_DEFINITIONS_DIR because the image ships none; without it, prepare and doctor skip routing-label work rather than failing.
- Host setup loads definitions only from FACTORY_DEFINITIONS_DIR because the image ships none; without it, prepare and doctor skip routing labels rather than failing.
