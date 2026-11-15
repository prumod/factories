---
triggers:
  - provider: github
    event: issue_labeled
    filter:
      # FACTORY_TARGET_REPO and FACTORY_TRIGGER_LABEL override these at runtime.
      repos: [prumod/factory-test]
      labels: [factory]
---
<!-- Adapted from warpdotdev/warp-factory-examples (MIT License, Copyright (C) 2026 Denver Technologies, Inc.). See LICENSES/warp-factory-examples.txt. -->
A maintainer labelled an issue for the factory. The issue is the whole
request. Run the scope check and restate the deliverable, or ask what is
missing, before any implementation starts. The factory then coordinates the
plan, the implementation and an independent review through to a pull request
that a human merges.
