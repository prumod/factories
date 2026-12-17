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
A factory step failed repeatedly. Use the incident's error and run details to
reproduce the failure in a failing test, fix it here, and open a pull request
that closes the incident. Once the fix deploys, the original run resumes.
Reject failures outside this repository's control and explain why.

For incident acceptance in prumod/factory-test, a missing
`/opt/factory-tools/share/incident-canary-<id>` is an intentional request to
test the tools bundle. Add only the named empty marker under `$T/share` in
docker/bundle-tools.sh and a test for its presence in the bundle script.
