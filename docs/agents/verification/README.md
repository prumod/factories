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
   bundle holds `/opt/factory-tools/share/incident-canary-CANARY`. Use a new CANARY for each acceptance. Wait for the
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

## Risk-based delivery on staging

Use only [prumod/factory-test-public](https://github.com/prumod/factory-test-public) for this test. Its main branch is public and protected. All issue text, PRs, logs and evidence must be safe to publish. Get approval for the staging deployment, App permissions, staging definition, temporary ruleset, test issue, one merge and cleanup before making those changes. Leave production and the original private fixture untouched.

1. On the staging host, check `gh api repos/prumod/factory-test-public/rules/branches/main`. Confirm that PRs, strict CI, deletion protection and force-push protection are active. Preserve the existing ruleset. Verify that the staging App can write Checks and cannot bypass rules. Save the original rulesets, staging registration and branch state.
2. Start a `factory-staging` branch at the public repository's current `main` if it is absent. The public default branch intentionally contains no factory definition. Prepare a reviewed definition in `.prumod-factory/` on the staging branch only. Set the target and automation repo filter to `prumod/factory-test-public`. Limit the assigning actor and assignee to a trusted maintainer. Omit incident routing, private network endpoints, credentials and external notifications. Keep the upstream license notice for adapted example files. Route Verify's passing outcome to `land` and include the following settings alongside the other Stages. Use an independent reviewer from another model family than the implementer.

   ```yaml
   merge:
     enabled: true
     review:
       method: merge-risk
       provider: agy
       model: gemini-4-neon-medium
       checks: [test, workflow-audit, gitleaks, codeql-javascript-typescript, codeql-actions]
   blueprint:
     stages:
       land:
         action: merge
         require: [{ ci: pass }, { verdict: pass }]
   ```

3. From the factories checkout run `scripts/validate.sh /absolute/path/to/factory-test-public/.prumod-factory`, then `scripts/merge-rules.sh --print /absolute/path/to/factory-test-public/.prumod-factory APP_ID` with the numeric staging App ID. Verify the only target is `prumod/factory-test-public`, the branch is `main`, and the temporary rule requires the five Actions jobs and three Factory checks without bypass. This rule affects **every** PR targeting that branch. With approval, repeat using `--apply`. Push only the staging definition branch and deploy the reviewed core to staging. Register the public repository separately by its GitHub ID. Wait for the registry to report the staging branch.
4. Use the assignment automation's trusted maintainer to open and assign one issue asking for exactly ten new lines in a documentation file. Apply the automation's routing label with its `@staging` suffix before assigning. Do not review or merge the PR manually. Wait for the Run Thread to show DONE.
5. On the staging host, run `docs/agents/verification/merge.sh ISSUE APP_ID` with the numeric issue and staging App IDs. Save the JSON output. It checks the stored verdict, assessment, exact refs, App identities, all eight required checks, one merge event, no approvals and a completed issue. A nonzero exit means acceptance is unproven. Investigate before starting another run.
6. Only with cleanup approval, restore the previous staging registration, staging definition ref and temporary ruleset state. Leave the permanent PR and CI protections in place. Keep the merged canary as evidence.
