# Contributing

## Before you start

- Open or find an [issue](https://github.com/prumod/factories/issues) first, so the change is agreed before you build it.
- Read [Coding standards](CODING_STANDARDS.md), the [Glossary](GLOSSARY.md) and the [Layout](docs/layout.md).
- `apps/backend` is a generic core: it must hold nothing specific to one organization. Organization values go in
  a definition: a repository's `.prumod-factory/` folder.

## Set up and check

You need Node 22 or later and Bun. The database tests need Docker.

```sh
bun install    # Install dependencies and the git hooks
bun run format # Format the code
bun run check  # Build, typecheck, lint, check formatting, test, and validate definitions and the core
```

The git hooks scan for secrets and check formatting before each commit, and run lint and typecheck before each
push. CI runs `bun run check` and the dashboard E2E tests.

## Pull requests

- Keep one change per pull request, with tests for new behavior.
- Workflows for pull requests from forks wait for a maintainer's approval before they run.
- By contributing, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).

## Security

Report vulnerabilities privately. See [SECURITY.md](SECURITY.md).
