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
