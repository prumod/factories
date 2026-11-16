# Example 12 (github-assigned-issue): foreman and implementer flow

## Sources read

Raw files, fetched from `raw.githubusercontent.com`, branch `main`, on 2026-11-16. The example tree (GitHub git-trees API, recursive) holds only these six files, with no `skills/` directory:

- [README.md](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/README.md) (12,793 bytes)
- [factory.yaml](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/factory.yaml)
- [agents/foreman/agent.md](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/foreman/agent.md)
- [agents/implementer/agent.md](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/implementer/agent.md)
- [automations/issue-assigned/automation.md](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/automations/issue-assigned/automation.md)
- [runners/linux-small.yaml](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/runners/linux-small.yaml) (the only runner file)

Comparison sources, raw:

- Root README: [README.md](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/README.md)
- Example 00 default foreman: [agents/foreman/agent.md](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/00-warp-default-agents/agents/foreman/agent.md)
- Example 00 default implement agent: [agents/implement/agent.md](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/00-warp-default-agents/agents/implement/agent.md)
- Example 01 quickstart: [foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/01-single-repo-quickstart/agents/foreman/agent.md), [implementer](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/01-single-repo-quickstart/agents/implementer/agent.md), [automation](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/01-single-repo-quickstart/automations/issue-labeled/automation.md)
- Example 02 SDLC: [foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/02-sdlc-issue-to-pr/agents/foreman/agent.md), [github-mention-assign automation](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/02-sdlc-issue-to-pr/automations/github-mention-assign/automation.md)
- Example 10 Linear foreman: [foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/10-linear-to-pr/agents/foreman/agent.md)
- Example 11 Jira foreman: [foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/11-jira-to-pr/agents/foreman/agent.md)
- Warp docs: [automation triggers](https://docs.warp.dev/factories/automation-triggers/) and [GitHub integration](https://docs.warp.dev/factories/integrations/github/). I searched both for "subagent", "dispatch", and "foreman". Neither describes how a foreman hands work to an implementation agent.

Line numbers below refer to the raw files as fetched. Quotes are exact. Labels: **[FILE]** = stated in a file, **[INFERENCE]** = my reading, **[UNVERIFIED]** = not confirmed by any source I read.

## Short answers

1. The foreman's prompt has a scope check, then restate and dispatch, then a step that runs "When the implementation agent reports back". The files do not say whether the foreman process stays alive during implementation. No file uses the word "wait".
2. The implementer opens the PR. The foreman posts all the issue comments the files describe.
3. After the implementer reports, the foreman checks the PR, posts one closing comment on the issue, and has no further step.
4. The README says the label must already be on the issue before assignment. Apply the label first, then assign `warp`. Otherwise the event is dropped and must be re-triggered by unassigning and reassigning.

## Key question 1: Does the foreman stay running, and does it wait for the implementer?

### Takeaway
[FILE] The foreman's prompt sets three stages: scope check, restate and dispatch, then a post-report step. [INFERENCE] The post-report step implies the foreman is still in its procedure after dispatch. [UNVERIFIED] Nothing in the example says whether that is a blocking wait, a suspended conversation, or a callback.

### Cited Findings
- **[FILE]** Scope check runs "Before dispatching anything": "If any check fails, post one comment on the issue that names the failing check and what would fix it, then stop. Do not start implementation." ([foreman L15-17](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/foreman/agent.md))
- **[FILE]** Dispatch and post-report steps: "3. Dispatch the implementation agent with the issue reference, the repository, and your restated deliverable." and "4. When the implementation agent reports back, verify that a pull request exists, links to the issue, and includes test evidence. Comment on the issue with the pull request link and a one-line summary of what changed." ([foreman L31-35](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/foreman/agent.md))
- **[FILE]** Role limit: "Do not implement changes." ([foreman L7-8](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/foreman/agent.md))
- **[FILE]** Automation instruction to the foreman: "Run the scope check, restate the deliverable on the issue, and coordinate implementation through to a pull request. Post progress as comments on the issue." ([automation L10-14](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/automations/issue-assigned/automation.md))
- **[FILE]** Dispatch input, implementer side: "The issue reference and the repository it belongs to." and "The foreman's restated deliverable and the evidence that will prove it is done." ([implementer L11-14](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/implementer/agent.md))
- **[FILE]** The implementer's escape route: "If the work turns out to need a decision the issue does not make, stop and report back to the foreman instead of guessing or expanding the pull request." ([implementer L27-29](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/implementer/agent.md))
- **[FILE]** Grep of all six raw files for "wait", "pause", and "follow" returns no matches.

### Inferences
- [INFERENCE] The foreman expects to remain in its procedure until the implementer's report arrives.
- [INFERENCE] Dispatch happens once. The files give no re-dispatch or follow-up instruction.

### Comparison with other examples
- **[FILE]** Example 01 (quickstart) foreman has the same shape without the scope check or the restatement comment: "3. Dispatch the implementer with the issue reference and your restated deliverable." and "4. When the implementer reports back, verify that a pull request exists and links to the issue." ([01 foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/01-single-repo-quickstart/agents/foreman/agent.md))
- **[FILE]** Example 02 foreman uses the word explicitly: "dispatch the spec agent and wait for a human to approve the spec before implementation" and "Wait for the mobile-build result before handing off the work." ([02 foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/02-sdlc-issue-to-pr/agents/foreman/agent.md)). Example 12 does not use that word.
- **[FILE]** Example 00 default implement agent: "If you find a real ambiguity that the issue, the spec, and the code do not resolve, do not guess. Send the question to the orchestrator, and pause until the answer arrives." and "After you report completion, the orchestrator can send you follow-up messages in this same conversation". Example 12's implementer has neither line. ([00 implement](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/00-warp-default-agents/agents/implement/agent.md))
- **[FILE]** Example 00 default foreman describes a conversation model: "Subagents keep their conversation and their context after they complete. Send subsequent work to the agent that already has the context, as a follow-up message in its conversation. Do not dispatch a new agent for it." and "step 6 ends your run at the PR hand-off gate, so completion happens on a later entry into the procedure". ([00 foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/00-warp-default-agents/agents/foreman/agent.md))
- [UNVERIFIED] Example 00 describes default agents only. I have no source that example 12 uses the same mechanism.

### Gaps
- No file says how dispatch works (blocking call, child conversation, queued task) or how the implementer's report returns to the foreman.
- The README says: "Schema validation alone does not prove prompt behavior." ([README, "Validate the example"](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/README.md)). The example does not claim its prompts were run.

## Key question 2: Which agent opens the PR and posts the issue comments?

### Takeaway
[FILE] The implementer opens the PR and reports to the foreman. The foreman posts every issue comment the files describe: restatement, failing-check comment, and final PR link. The automation asks for "progress" comments but does not name an agent. The implementer's prompt never mentions issue comments.

### Cited Findings
- **PR, implementer.** "A pull request against the repository's default branch from a branch named `factory/issue-<number>-<short-slug>`, containing the change, tests for the changed behavior, and a description of what changed and how it was verified. The description links the issue with `Closes #<number>`." ([implementer L17-20](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/implementer/agent.md)) Procedure step: "4. Open the pull request and report back." (implementer L32)
- **Implementer report.** "A completion report to the foreman with the pull request reference and the commands you ran with their results." (implementer L21-22). The report goes to the foreman, not to the issue.
- **Restatement comment, foreman.** "2. Post that restatement as a comment on the issue so the maintainer can correct you before work starts." ([foreman L29-30](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/agents/foreman/agent.md))
- **Failing-check (out-of-scope) comment, foreman.** "post one comment on the issue that names the failing check and what would fix it, then stop" (foreman L15-17). README expected behavior: "the foreman posts one comment naming the failing check ... and stops. It creates no branch or pull request. The assignment stays in place." ([README, "Assign a sample issue"](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/README.md))
- **Final PR-link comment, foreman.** "Comment on the issue with the pull request link and a one-line summary of what changed." (foreman L34-35)
- **Progress comments, unnamed agent.** "Post progress as comments on the issue." ([automation L13-14](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/automations/issue-assigned/automation.md))
- **Restatement wording is an example.** README: "along the lines of 'Deliverable: ...'" (README, "Assign a sample issue", expected result 2, lines 202-207). The prompt requires a restatement and the evidence, not that exact phrasing.

### Inferences
- [INFERENCE] In this example the implementer's only outward channels are the PR and the report to the foreman. Issue comments come from the foreman.

### Gaps
- **PR label.** README says: "Warp creates this label with the factory, and the foreman keeps it on everything it touches." (README L50-55). README expected result 3 says the PR carries "the `factory:Acme` label" (README L208-210). Neither agent prompt tells any agent to apply a label. The GitHub docs say: "Issues and pull requests the factory opens or adopts carry its factory:<alias> label." ([GitHub integration docs](https://docs.warp.dev/factories/integrations/github/)). [UNVERIFIED] Which mechanism applies it in this example. Example 00's foreman has an explicit label step (step 6) and example 02's foreman has one (step 6). Example 12's foreman has neither.

## Key question 3: What does the foreman do after the implementer reports back?

### Takeaway
[FILE] The foreman verifies the PR, posts one comment on the issue with the PR link and a one-line summary, and has no further step. The prompt ends: "A human always reviews and merges the pull request. Never merge." (foreman L37)

### Cited Findings
- **[FILE]** Verify, then comment (foreman L33-35, quoted above).
- **[FILE]** README expected results 4 and 5: "4. The factory posts a final comment on #42 with the pull request link and a one-line summary of the change. 5. A human reviews and merges. The factory never merges." (README, "Assign a sample issue", lines 210-213)

### Inferences
- [INFERENCE] The foreman's procedure ends after the closing comment. The prompt has no completion, label-check, or status-update step.
- [INFERENCE] The verify step has no failure branch. It says to check that a PR exists, links the issue, and includes test evidence, but says nothing about what to do when a check fails.

### Gaps
- **Scope question after dispatch.** The implementer may "stop and report back to the foreman" (implementer L27-29). The foreman prompt has no step for handling that report.
- **Review feedback.** The automation has one trigger, `issue_assigned` ([automation L4](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/12-github-assigned-issue/automations/issue-assigned/automation.md)). Within this definition, a PR review comment starts nothing, and no file says how review feedback reaches the implementer. Example 02 has a `pull_request_mentioned` trigger for this purpose ([02 automation](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/02-sdlc-issue-to-pr/automations/github-mention-assign/automation.md)). Example 10 says: "Send review feedback or answers to the implementation agent's existing conversation rather than dispatching it again." ([10 foreman](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/examples/10-linear-to-pr/agents/foreman/agent.md))
- **Seeded automations.** README: "Inspect existing automations before adding either route. Reuse or narrow setup-seeded handlers and preserve their unrelated triggers." (README L99-100). [UNVERIFIED] Whether a factory created from this example has extra seeded handlers that cover PR comments or mentions.
- **Completion.** Unlike example 00 step 7 (`complete_task`), example 12 has no completion step.

## Key question 4: What does the README say about the label, the assignment, and their order?

### Takeaway
[FILE] The routing label must be on the issue before the assignment. Apply the label first, then assign `warp`. A label added after the assignment does not trigger work. To retry, add the label, then unassign and reassign. [INFERENCE] The order matters because the only trigger is `issue_assigned`, and filters combine with AND.

### Cited Findings
- **Label is required and must come first.** "The `labels: ["factory:Acme"]` filter requires the routing label, `factory:<alias>`. Warp creates this label with the factory, and the foreman keeps it on everything it touches. Because filters combine with AND, the label must already be on the issue when the assignment happens. Apply it first, then assign." (README L50-55)
- **Missing label drops silently.** "An assignment to the factory on an issue without the label is silently dropped. No run starts, nothing is posted on the issue, and nothing appears in the dashboard." (README L59-61). "An assignment has no such fallback. Add the label, then unassign and assign again. The original event is not replayed." (README L64-65)
- **AND logic.** "Filter keys combine with AND. An assignment that misses a filter starts no run through this automation and posts no explanation." (README L15-16). Docs: "Filter keys combine with AND." ([automation triggers docs](https://docs.warp.dev/factories/automation-triggers/), section "Matchers and defaults")
- **Assignee filter matches the login just assigned.** "The `assignees: [warp, warp-factory]` filter sets the identity scope. It matches the login that was just assigned, not the issue's whole assignee list." (README L47-49). The `warp-factory` login is an earlier name (README L13-14).
- **Other assignees do not trigger.** "Assigning a different user does not trigger work, even on a labeled issue." (README L66). "Assigning a pull request does not trigger work." (README L69-70)
- **Bot assignments are dropped by default.** "An assignment made by a bot or app, such as an auto-assign action, is dropped because GitHub triggers skip bot senders by default (`skip_bots: all`)." (README L73-75). Docs: "skip_bots: all skips all bot-authored events; self skips Warp-owned bots; none removes that exclusion." ([automation triggers docs](https://docs.warp.dev/factories/automation-triggers/))
- **Assignability and attribution.** Confirm `warp` is "offered in the assignee picker" (README step 5, L145-152). Each assigner must "connect their GitHub account to Warp and confirm their membership in the factory's Warp team. The run is attributed to that account." (README step 6, L153-155)
- **Test sequence.** "Prepare issue #42 in `acme/api-service`, already labeled `factory:Acme`" and "A maintainer assigns the issue to `warp`." (README, "Assign a sample issue", lines 187-198)
- **Docs.** "Mentions and assignments - Start work by mentioning @warp or assigning the factory." and "Its repositories and permissions control access; automation filters only control when work starts." ([GitHub integration docs](https://docs.warp.dev/factories/integrations/github/))

### Inferences
- [INFERENCE] The "label first" rule follows from the automation's single trigger, `issue_assigned` (automation L4). No `issue_labeled` trigger exists in this definition, so adding the label later starts nothing.
- [INFERENCE] The README's "Warp creates this label" claim is consistent with the GitHub docs, which say Warp creates the label with the factory in the mention flow. I did not check that the label exists for this example's factory.

### Gaps
- [UNVERIFIED] The README's "The original event is not replayed" and the "silently dropped" behavior. The README states them and I have no run record.
- [UNVERIFIED] Whether the first-run results in "Check the first-run results" (README L224-234) match a live run. The README says they should be checked, not that they were.

## Ancillary definition facts

- **[FILE]** `factory.yaml`: `alias: Acme`; `repositories: - owner: acme name: api-service`; `agentDefaults: model: auto, runner: linux-small`.
- **[FILE]** Runner `linux-small.yaml`: `instanceShape: vcpus: 2, memoryGb: 4`; `platform: os: linux, arch: x86_64, linux: dockerImage: node:22-bookworm-slim`.
- **[FILE]** Neither `agent.md` sets a `model` or `runner`, so both inherit `agentDefaults`.
- **[FILE]** Frontmatter: foreman `agentType: FOREMAN`, implementer `agentType: IMPLEMENT`.
- **[FILE]** Automation trigger: `provider: github`, `event: issue_assigned`, filter `repos: [acme/api-service]`, `assignees: [warp, warp-factory]`, `labels: ["factory:Acme"]`.

## Unverified claims (consolidated)

1. The foreman process stays alive, or is suspended, until the implementer reports. (No source for the mechanism.)
2. How the implementer's report reaches the foreman.
3. Which mechanism applies `factory:Acme` to the PR and the issue.
4. The dashboard work item (README expected result 1).
5. Behavior when the label is added after the assignment, and "the original event is not replayed."
6. Whether factory setup seeds extra handlers that cover PR comments or mentions.
7. Whether example 00's conversation model (follow-ups to the same subagent) applies to example 12.

## Recommendation for next check (not run)

Read the Warp factory docs pages on how factories run agents (the "How Factories work" and "Factory agents" pages were in the docs navigation, but I did not fetch them). That is the most direct way to settle questions 1 and 3.
