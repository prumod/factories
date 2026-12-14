---
triggers:
  - provider: github
    event: issue_labeled
    filter:
      repos: [prumod/factory]
      labels: ["factory:Factory"]
      # Incident issues: the factory's GitHub App opens them with this label (incidents.labels in a definition).
      authors: ["prumod-factory[bot]"]
      skip_bots: none
---
This issue is an incident: a run of one of the factories escalated because one of
its steps kept failing, and the issue holds the last error and where it happened.
The failure is the factory's (its core, image or agent tools), not the task's.
Reproduce it in a failing test, fix it, and deliver a pull request that closes this
issue: once the fix is merged and deployed, the escalated run continues by itself.
If the failure is not the factory's to fix, reject the issue with the reason.

On staging, an error that names a missing `/opt/factory-tools/share/incident-canary-<CANARY>`
file comes from the staging acceptance of incidents (docs/agents/verification/incidents.sh):
it is the factory's to fix, on purpose. The fix is one line in docker/bundle-tools.sh that
creates that empty file under "$T/share", with a test that the script holds that line. Do not
add build arguments, flags or workflow changes: the empty file is harmless in production.
In this sandbox bun is not on PATH (prumod/factories#427) and CI=1 makes the backend tests
demand a database (prumod/factories#429): write every test command as
`env -u CI /workspace/.tools/node_modules/.bin/bun run --cwd apps/backend test <file>`,
with a test file that needs no database.
