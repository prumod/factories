# factory

Self-hosted software factory: GitHub issues become verified, risk-gated pull requests. It runs on one host under Docker Compose.

## Why use it

- **Isolated Workers.** Each Stage runs its Worker in a fresh sandbox (a Runner) with deny-by-default network access.
- **Independent review.** The implementing and reviewing Workers must run on different models.
- **Evidence before a PR.** A red test run or a tamper finding fails verification.
- **Human escalation.** When fix attempts run out, the factory comments on the issue and sends a Slack notice.

## How it works

A run starts when an issue that carries a factory's routing label is assigned to a login listed in that factory's automation.

```
RECEIVED → triage → plan → implement → verify → [GRADE] → OPEN_PR
```

The Foreman picks Transitions in the root Scope. The Blueprint can pause a Stage at a Gate, and a Worker can ask a Question. An Owner or Member replies in the Run Thread. After the PR opens, CI can send a change back for another implementation attempt.

## Core and definitions

The core in `apps/backend` is generic and holds nothing specific to one organization. Each factory's definition lives in its target repository, in a `.prumod-factory/` folder: its blueprint (Stages), Workers, automations, Runners, skills and policies. The factory loads a definition when the owner registers its repository on the dashboard.

| Repository | Routing label |
|---|---|
| prumod/factory (this repo's [`.prumod-factory/`](.prumod-factory/)) | `factory:Factory` |
| prumod/factory-test | `factory:Prumod` |
| prumod/cairn | `factory:Cairn` |

To add a factory, add a `.prumod-factory/` folder to its repository and register the repository. Do not change the core.

## Quick start

You need Docker Engine with Compose 2.17 or later, `gh`, `jq`, Node 22 or later, and Bun.

1. Install dependencies:

   ```sh
   bun install
   ```

2. Create the GitHub App:

   ```sh
   scripts/setup.sh github-app create --public-url https://<dashboard hostname>
   ```

3. Install the App on the target repository, then connect its key:

   ```sh
   scripts/setup.sh github-app --key deploy/github-app/private-key.pem
   ```

4. Create a Claude token and write `deploy/.env`:

   ```sh
   claude setup-token
   scripts/setup.sh env
   ```

5. Create the routing labels and pull the container images:

   ```sh
   scripts/setup.sh prepare
   ```

6. Confirm that setup is complete. The command prints anything still missing and the next action:

   ```sh
   scripts/setup.sh doctor
   ```

7. Start the stack:

   ```sh
   bun run server
   ```

To start a run, open an issue on a target repository, add its routing label, then assign it to a login listed in the definition's `automations/issue-assigned/automation.md`. Add the label first: assigning before labelling does not start a run.

See [Running the factory](docs/running.md) for manual setup, the dashboard, staging and security.

## Development

```sh
bun install    # Install dependencies and the git hooks
bun run check  # Build, typecheck, lint, check formatting, test, and validate definitions and the core
bun run ci     # Run check and the dashboard E2E tests, as CI does
```

The git hooks scan for secrets before each commit and push, check formatting before each commit, and lint the workflow files when they change. The secret scan and the workflow lint use pinned tools (gitleaks, actionlint and zizmor). On Linux x86_64 the scripts download them on first use. On other platforms, install the versions that `scripts/secret-scan.sh` and `scripts/lint-workflows.sh` pin and put them on `PATH`.

## Documentation

| Read | When you need to |
|---|---|
| [Vision](VISION.md) | Understand the product scope and durable principles |
| [Specification](SPEC.md) | State or verify an observable system guarantee |
| [Product principles](docs/PRODUCT.md) | Decide what belongs in the current product |
| [Design principles](docs/DESIGN.md) | Make an architectural or implementation choice |
| [Project goals](docs/GOALS.md) | Read measurable success criteria and their commands |
| [Compatibility](docs/COMPATIBILITY.md) | Understand OFS 0.1 compatibility and Prumod extensions |
| [Running the factory](docs/running.md) | Set up, operate or troubleshoot a deployment |
| [Layout](docs/layout.md) | Change definition files, templates or the core |
| [Testing](docs/testing.md) | Add or run tests |
| [Coding standards](CODING_STANDARDS.md) | Write code for this repository |
| [Glossary](GLOSSARY.md) | Check a domain term |
| [Packages](packages/README.md) | Add or import a shared package |
| [Contributing](CONTRIBUTING.md) | Propose a change |
| [Security policy](SECURITY.md) | Report a vulnerability |
| [Agent guidance](AGENTS.md) | Work on this repository as a coding agent |
| [Issues](https://github.com/prumod/factories/issues) | Find or file work |

## License

This project is licensed under the [Apache License 2.0](LICENSE). Third-party notices are in [`LICENSES/`](LICENSES/).
