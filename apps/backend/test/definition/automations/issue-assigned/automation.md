---
triggers:
  - provider: github
    event: issue_assigned
    filter:
      repos: [prumod/factory-test]
      assignees: [TiagoJacinto]
      labels: ["factory:Prumod"]
---
A maintainer assigned an issue carrying this factory's routing label to the
factory. The assignment is the whole request. Scope the issue, restate the
deliverable on the issue, and coordinate implementation through to a pull
request. If the issue is not actionable, say what is missing in one comment
and stop.
