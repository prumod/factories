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

This canary changes a shared branch. Get approval for the staging deployment, App permissions, ruleset, test issue, one merge and cleanup before making those changes. Keep the production definition disabled.

1. On the staging host, check `gh api repos/prumod/factory-test/rules/branches/main`. A 403 means the repository cannot currently prove enforcement. Stop before changing anything. Confirm the staging App can write Checks and has no bypass permission. Save the original ruleset and definition branch state for approved cleanup.
2. In a checkout of `prumod/factory-test`, edit `.prumod-factory/factory.yaml` on `factory-staging`. Change Verify's passing target from `end` to `land`. Add the following entries at the indicated levels, retaining the existing Stages and Runner. Use an available reviewer from another model family than the implementer.
   ```yaml
   merge:
     enabled: true
     review:
       method: merge-risk
       provider: agy
       model: gemini-4-neon-medium
       checks: [test]
   blueprint:
     stages:
       land:
         action: merge
         require: [{ ci: pass }, { verdict: pass }]
   ```
3. From the factories checkout run `scripts/validate.sh /absolute/path/to/factory-test/.prumod-factory`, then `scripts/merge-rules.sh --print /absolute/path/to/factory-test/.prumod-factory APP_ID` with the numeric staging App ID. Verify the only target is `prumod/factory-test`, the branch is `main`, and the rules require all four checks with no bypass. Applying the rules affects **every** PR targeting that branch. With approval, repeat using `--apply`. Push only the staging definition branch and deploy the reviewed core to staging. Wait for the registry to report that branch.
4. Open one issue asking for exactly ten new lines in a documentation file. Add `factory:Prumod@staging` and assign it to the login named by the assignment automation. Do not review or merge the PR manually. Wait for the Run Thread to show DONE.
5. On the staging host, run `docs/agents/verification/merge.sh ISSUE APP_ID` with the numeric issue and staging App IDs. Save its JSON output. It checks the stored verdict, assessment, exact refs, GitHub checks, one merge event, no approvals and a completed issue. A nonzero exit means acceptance is unproven. Investigate before starting another run.
6. Only with cleanup approval, restore the previous ruleset and staging definition ref. Keep the merged canary as evidence. Verify staging returns to the original definition.
