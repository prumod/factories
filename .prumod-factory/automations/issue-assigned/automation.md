---
triggers:
  - provider: github
    event: issue_assigned
    filter:
      repos: [prumod/factory]
      assignees: [TiagoJacinto]
      labels: ["factory:Factory"]
---
<!-- Copied from an example set (MIT License, Copyright (C) 2026 Denver Technologies, Inc.). See LICENSES/example-set.txt. -->
A maintainer assigned an issue carrying this factory's routing label to the
factory. The assignment is the whole request. Run the scope check, restate
the deliverable on the issue, and coordinate implementation through to a pull
request. If information is missing, pause at the clarification Gate for a
reply in the Run Thread. If the issue is out of scope, reject it with a reason.
