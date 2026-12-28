---
status: accepted
---

# Definition, configuration and template decisions

These decisions about definition loading, configuration, validation, templates and the factory's own definition were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `.prumod-factory/factory.yaml`

- The factory definition is adapted from an MIT-licensed example set; its attribution and license text live in LICENSES/example-set.txt and must stay with derived files.
- max_concurrent_runs starts at 1 (Claude Pro) or 2 (Max) because Anthropic publishes no concurrency limit for subscriptions; raise it only after observing headroom.
- The factory's own definition folder (.prumod-factory/**) is a protected path: a run must never be able to change the rules that govern it.

## `.prumod-factory/policies/agent-permissions.yaml`

- Agents never receive the GitHub token; the orchestrator's push broker is the only writer, so it is where agent-permissions (branch prefix, force push, protected paths) are enforced.
- Secrets enter a sandbox only as per-command environment variables, never as ambient sandbox environment, limiting which processes can read them.

## `.prumod-factory/runners/linux-small.yaml`

- The linux-small runner is copied from an MIT-licensed example set (Copyright 2026 Denver Technologies); its attribution lives in LICENSES/example-set.txt and must be kept.
- Debian login shells reset PATH, so setup writes the current PATH into ~/.profile so login-shell commands see the same tools (bun, initdb) as non-login done checks.
- Spec examples run `corepack enable`, which writes shims beside the corepack found on PATH; setup links corepack into node_modules/.bin so those shims land in a user-writable location.

## `apps/backend/defaults/policies/redaction.yaml`

- The default redaction policy applies to every stored transcript, log and evidence text file: any text matching its patterns is redacted before it is stored.

## `apps/backend/src/components.tsx`

- Core prompt components return Markdown strings and render nothing (empty string) when they have nothing to say, so prompts can compose them unconditionally.
- fenceFor makes a code fence longer than any backtick run in the text, so embedded output can never close the fence early.
- Lapses lists only stakes whose unaided attachment was graded Again, each with the grader's reason, so the next prompt sees what was forgotten without help.
- IssueRef renders a bare #N so GitHub links it to an issue in the target repository; it only works in text posted to that repository.

## `apps/backend/src/config.ts`

- Code host messages, PR bodies and Worker prompts are owned by the core (core-templates.tsx); the definition is the only input carrying organization or person data, and core code never overrides it.
- The core (code and schemas) lives in FACTORY_HOME; factory definitions live in FACTORY_DEFINITIONS_DIR (default definitions/ at the repo root), and one process runs one engine per definition.
- Definitions may hold folders of spec features that do not run yet (scorers, benchmarks, webhooks) so spec-valid definitions load; only DEFINITION_FILES feed the version hash.
- The factory version hashes the TypeScript core sources, schemas, defaults and package.json plus the repo-root bun.lock, so a dependency change alters the version too.
- A fixed wait for a person (AWAIT_ANSWER, AWAIT_GATE) defaults to 7 days when timeouts_minutes does not list its state, as decided in spec #178.
- Definition YAML is parsed with duplicate keys allowed and the last one winning, matching PyYAML safe_load, so definitions written for the earlier Python core still load.
- definitionFiles returns relative '/'-separated paths in code point order so the version hash is deterministic across platforms.
- Stage.comment is a factory addition to OFS 0.1: the name of the result output the core posts on the issue once per stage visit.
- 0.1 definitions spell GitHub events like Warp (issue_commented, pull_request_commented); the loader maps them to the core's event names.
- skip_bots follows Warp's semantics: `all` (default) ignores a bot's assignment or labeling, `none` lets it start a run.
- 0.1 trigger matching compares logins case-insensitively, treats absent filters as wildcards, and applies only filters the definition declares.
- toInt mirrors Python int() (numbers truncate, integer strings parse, else throw) so config values coerce as they did in the Python core.
- truthy mirrors Python bool() (empty containers/strings, zero, null are false) so config flags coerce as they did in the Python core.
- Stake scheduler settings default to Anki's spaced-repetition defaults when factory.yaml's scheduler omits them.
- Config.blueprint is null when factory.yaml declares no stages; callers must handle a factory without a blueprint.
- Spec features that load but do not run yet (scorers, benchmarks, webhooks, integrations) are tracked by file so the core can report them rather than silently ignoring them.
- Factories in different deployment environments share the target repo, so outside production each automation label L becomes L@<environment>; an issue reaches only the factory its label names. Null environment means production.
- issueTriggers are ordered by automation name and an issue is handled by the first one it matches, so ordering decides precedence.
- githubTriggers are ordered by automation name then declaration, an issue goes to the first match, and labels carry the deployment environment suffix.
- A PR a run opens carries those of the automation's routing labels that the ticket has; scheduled automations have none.
- Config.emit is the only path from model or sandbox text to the Code host, and it defuses every @mention for host events, so generated text can never ping people.
- The target repository is the first entry of factory.yaml repositories; the factory works on that one only.
- The target repository is read, cloned and pushed under GitHub's current name (set by the engine after its first read), falling back to the configured name, so a renamed repository keeps working.
- protectedPaths always adds the definition's own folder when fetched from the target repo, whatever protected_paths lists, because a run must not change the rules that run it.
- The definition folder is protected only when it was fetched from the target repository itself; a definition from another repository or a local folder adds no protected paths.
- When the definition lives at the repository root, protect only the definition's own entries and files, not the whole repository, which would block every change.
- An unlisted state times out after 60 minutes, except person waits (AWAIT_GATE, AWAIT_ANSWER), which get 7 days per spec #178. timeoutS returns seconds despite the setting being in minutes.
- Incident issue labels carry the deployment environment suffix like automation labels, so only the factory of the same environment picks the incident up; null means the factory files no incidents.
- Merge authorization binds to the definition's content hash only, excluding the registry commit suffix (after '@'), so a new registry commit with identical content keeps authorization.
- workerForRole returns a worker only when exactly one has a workerRole matching the run-record role; with none or several it returns null, so a step names its worker only when the definition is unambiguous.
- A definition fetched from a GitHub folder carries that commit in its version, tying runs to the exact definition commit.

## `apps/backend/src/dashboard-definition.ts`

- The dashboard snapshots definition files once at load and redacts them, so screens show what the version hashes, not later disk contents; files whose real path escapes the definition directory or exceed the limit are kept as refusals.

## `apps/backend/src/definition-source.ts`

- The definitions fetcher reads a repository's factory folder with the factory's own GitHub App installation using only JSON API calls (branch ref, recursive commit tree, one blob per file), because the GitHub client reads every response as text. Folders are stored per source and commit SHA; the accepted one is recorded by name.
- Fetched definition folders are keyed by a hash of the source (repo, branch, subfolder) and then the commit SHA, so a rejected fetch can never replace the folder another source, or another subfolder at the same commit, has recorded as current.
- Branch ref API paths URL-encode each slash-separated segment of the branch name separately, so branch names containing # or ? stay inside the path while slashes remain path separators.
- hasBranch treats only GitHub's 404 as an absent branch and rethrows every other failure, because a transient or permission error is not evidence that the branch does not exist.
- Ad-hoc checks of a definitions commit download into a temporary scratch folder that is removed afterwards and never into the watcher's per-commit definition folder, so a check can never race the watcher's own download of the same commit.

## `apps/backend/src/jsx-runtime.ts`

- jsx-runtime.ts exists only as the entry the compiler imports for every .tsx file (jsxImportSource "#jsx") so templates need no JSX import; the runtime itself lives in template.ts.
- Templates may use only an explicit list of HTML tags; an unknown tag is a type error, restricting what template output can contain.

## `apps/backend/src/ofs-automation.ts`

- Automation triggers use Warp's syntax; because the OFS schema accepts any filter object, this module defines which GitHub events and filter keys the factory runs, the in/not_in/list matchers, and cron schedules with the factory's timezone.
- Supported events and their filter keys follow Warp's documentation, and are held in a Map so an event named like an Object prototype key (toString) is not mistaken for a supported event.
- skip_bots may be none only for issue_assigned and issue_labeled, so a bot's assignment or labelling can start a run but bot comments cannot.
- repos, assignees and authors filters are matched case-insensitively because GitHub compares logins and owner/repo names without regard to case.
- A null schedule.name equals an omitted name, because the OFS schema's optionalText makes null and absence the same.

## `apps/backend/src/ofs-definition.ts`

- Automations are read before the unsupported-forge rejection, like Workers, so spec rules M6/M7 report a bad repository reference before an unsupported forge error hides it.

## `apps/backend/src/ofs-forges.ts`

- SPEC.md 5.1 forge rules compare repositories, codeForges and requiredRepos, which the schema cannot express; they run before the factory's own rejection of requiredRepos and non-GitHub forges so spec violations are reported as such.

## `apps/backend/src/ofs-measures.ts`

- Spec features that only measure or notify (scorers, benchmarks, webhooks, integrations) are validated at load but do not run; each is surfaced as not running yet with the file that declares it.
- Credential-bearing headers are identified by exact standardized names (RFC 9110, RFC 6265), case-insensitively, not by substring, since a name containing a word like auth says nothing about its content.
- A webhook's deliveryIdHeader must be a valid header token and must not name a credential-bearing header (spec M29, M30), so delivery ids never expose credentials.

## `apps/backend/src/ofs-schema.ts`

- The factory's schema overlay adds keys to upstream OFS properties and fails if upstream already defines one, signalling the overlay no longer matches the upstream schema.
- Only root blueprint Stages accept a trusted action (a root delivery target); nested Scopes keep the upstream Stage schema.

## `apps/backend/src/ofs-scorers.ts`

- Scorer rules from SPEC.md 5.7 that the schema cannot express are checked in code: non-empty rubric (M31), named Workers and Stages exist (M32), unique name (M33), labels can both pass and fail (M34).

## `apps/backend/src/template.ts`

- Templates are JSX rendered directly to Markdown strings: lowercase tags are HTML tags with a Markdown form, capitalised tags are component functions, and each element becomes a string as it is built.
- In template child slots false, true, null and undefined render nothing, so conditional JSX like {cond && <x/>} works as in React.
- codeSpan uses a backtick fence longer than any backtick run in the text, padding with spaces when text starts or ends with a backtick, so no content can terminate the code span early.

## `apps/backend/src/templates.ts`

- The core's text (issue comments, PR body, prompts) is produced by emitting typed events; core-templates.tsx handles each with Markdown. The event map is the shared contract: each event has exactly one handler, payloads hold only data existing at that moment, and definitions hold no templates.
- A deliverable's verification is either a command the factory runs, where exit 0 means done, or a criterion string the reviewer judges.
- Only unaided attachments graded Again are reported as lapses in the PR body.
- A stage's result kind is decided by its Worker's role (blueprint ResultKind), not declared per stage.
- workerRole is the role a stage's worker.md declares; findings from a version-0.1 review Worker are advisory rather than blocking.
- Each event's data holds only what exists at that moment and is not yet on the run; the run in the payload already includes what the emitting step just stored, such as run.plan.
- The output-comment event posts a 0.1 Stage's comment output as an issue comment; the Stage's result carries that comment as its text field.
- The gate-wait event posts an issue comment announcing that a 0.1 Gate is waiting for a reply in the Run Thread, linking the thread when it exists.
- When a run escalates because a step in some state kept failing, the factory files an issue in the incidents repository (not the source issue) with the state, error and try count.
- A stage prompt is assembled in a fixed order: the Worker's own prompt, the stage instructions, then core-added run context (enforced stake rules, protected paths, test command, last fix feedback, Skills, outgoing routes).
- In a goal-rounds stage, each extra round is a claude -p --continue turn whose prompt reports that the verification command still fails.
- Per ADR 0002, resuming a Stage after a wait is a claude -p --continue turn whose prompt contains the Worker's request and the person's reply, both redacted.
- Per ADR 0005, an agent that died unwatched in its sandbox during an Orchestrator restart is relaunched with claude -p --continue and told its session was interrupted, to continue and to check its last tool call.
- HOST_EVENTS lists the events whose text is published to the code host as an issue comment or PR description, so their output must be redacted before leaving the factory.
- EVENTS lists every event the core renders; each must have exactly one handler in core-templates.tsx.

## `apps/backend/src/validate.ts`

- validate DIR checks one definition if DIR holds factory.yaml, else every subdirectory with factory.yaml, whose factory names must differ; schemas come from the core; exit 0 valid, 1 invalid, 2 bad usage.
- One Ajv instance validates all core schemas because each new instance rebuilds the JSON Schema meta-schema, which dominated check time.
- The stakes/ directory is optional in a definition; each stakes/<name>.md needs front matter matching stake.schema.json and a body.
- A directory with no definitions is checked as a single definition so the checker reports what is missing instead of passing vacuously.
