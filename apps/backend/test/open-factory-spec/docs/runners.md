# Runners (`runners/<name>.yaml`)

**Runners** define the cloud sandboxes used by worker and scorer runs, including their operating system, CPU architecture, container image or OS version, compute sizing, setup commands, and optional GUI capabilities.

- **Path:** `runners/<name>.yaml`
- **Schema:** [`schemas/runner.schema.json`](../schemas/runner.schema.json)
- **Specification:** [`SPEC.md` §5.5](../SPEC.md#55-runners-runnersnameyaml)

---

## Example

```yaml
description: Standard Linux x86_64 build and test sandbox.
instanceShape:
  vcpus: 4
  memoryGb: 8
platform:
  os: linux
  arch: x86_64
  linux:
    dockerImage: node:22-bookworm
setupCommands:
  - export PAGER=cat
  - corepack enable
```

---

## Overview

- **Multi-platform sandboxes:** Runners support Linux containers, macOS, and Windows so teams can pair lightweight Linux sandboxes with general tasks while reserving macOS or GPU-capable setups for specialized builds.
- **Repeatable setup:** Compute sizing, container images, and shell setup commands live in version control so every run starts from a consistent environment.
- **Interactive verification:** Runners can optionally enable computer-use / GUI tooling so workers can verify web or desktop changes visually.

## Further reading

For more detail on how cloud and self-hosted runners are implemented and managed within Warp Factories, see [Runners for Warp Factories](https://docs.warp.dev/factories/runners/) in the Warp documentation.
