---
triggers:
  - provider: github
    event: issue_assigned
    filter:
      repos: [example/api]
      assignees: [factory-bot]
      labels: [factory]
---
Implement the assigned issue.
