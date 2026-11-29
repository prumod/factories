# Security policy

## Report a vulnerability

Do not open a public issue for a vulnerability. Report it privately through
[GitHub private vulnerability reporting](https://github.com/prumod/factories/security/advisories/new).

Include the affected version or commit, the steps to reproduce, and the impact you expect.
You get a first answer within 7 days.

## Supported versions

Only the latest commit on `main` receives fixes. There are no release branches.

## Scope

In scope: the core (`apps/backend`), the dashboard (`apps/browser`), the shared packages, the deployment files in
`deploy/`, and the GitHub Actions workflows.

The factory's security design is described in [Running the factory](docs/running.md#security).
