# Staging verification

Scripts that accept a behavior on staging (see [docs/running.md](../../running.md#staging)) by driving a real run and
checking what it left behind. They run on the staging host: they read the staging database through
`docker exec factory-staging-postgres-1 psql` (only `SELECT`), and they use `gh` as a person who may start runs.

## Incidents: `incidents.sh`

Forces a step of a `prumod/factory-test` run to keep failing on staging, then checks the incident it files in
`prumod/factories` (term Incident in [GLOSSARY.md](../../../GLOSSARY.md)).

1. `incidents.sh prepare CANARY` pushes branch `factory-staging` of `prumod/factory-test`. Its definition sets
   `incidents.repository: prumod/factories` and `incidents.labels: ["factory:Factory"]`, so the staging
   `prumod/factories` factory picks the incident up. Its Runner's setup command fails until the deployed agent tools
   bundle holds `/opt/factory-tools/share/incident-canary-CANARY`. The bundle holds it only when the staging image is built
   with `INCIDENT_CANARY=CANARY` (a build-arg of `deploy-staging.yml`), so each acceptance needs a new CANARY, that
   build-arg changed to it, and a new staging build. Wait for the
   staging log line `started from the registered repository prumod/factory-test branch factory-staging`.
2. `incidents.sh start` opens a test issue, adds `factory:Prumod@staging` and assigns it. It prints the issue number.
3. `incidents.sh filed ISSUE` waits for the run to escalate and fails unless exactly one issue that a Bot opened in
   `prumod/factories` names the run.
4. When the fix is merged and deployed, `incidents.sh continued ISSUE` waits for the run to leave `ESCALATED` and for
   a step to succeed after the escalation. Staging deploys pull request heads, not `main`: after the merge, run the
   `deploy-staging` workflow on `main` (`gh workflow run deploy-staging.yml -R prumod/factories -f ref=main`) so the
   staging core contains the merge commit.
5. `incidents.sh cleanup` deletes the branch, so staging runs `prumod/factory-test` from `main` again. Close the test
   and incident issues.

`TIMEOUT_S` (default 1800) bounds each wait; `ASSIGNEE` overrides the login the issue is assigned to.
