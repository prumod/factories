# Factory Definition (`factory.yaml`)

`factory.yaml` is the root manifest of a Software Factory. It connects repositories, credentials, tools, and external work sources, sets the default execution settings workers and scorers inherit, and optionally defines a [`blueprint`](./blueprints.md) workflow.

- **Path:** `factory.yaml`
- **Schema:** [`schemas/factory.schema.json`](../schemas/factory.schema.json)
- **Specification:** [`SPEC.md` §4 & §5.1](../SPEC.md#51-factory-factoryyaml)

---

## Example

```yaml
schemaVersion: "0.1"
name: acme-engineering
description: Ships fixes, features, and crash investigations across Acme services.

codeForges:
  - github

repositories:
  - owner: acme-eng
    name: storefront
  - owner: acme-eng
    name: payments-api

secrets:
  - NPM_READ_TOKEN
  - SENTRY_AUTH_TOKEN

mcpServers:
  linear:
    url: https://mcp.linear.app/sse

integrations:
  - type: slack
  - type: linear

workerDefaults:
  model: claude-sonnet-4-6
  runner: linux-standard
  secrets:
    - NPM_READ_TOKEN

scorerDefaults:
  model: claude-haiku-4-5
  runner: linux-standard
```

---

## Overview

- **Repositories & integrations:** Scopes which codebases workers can inspect and change, and connects the factory to collaboration and tracking tools such as Slack, Linear, or Jira.
- **Shared defaults:** `workerDefaults` cascade down to [`workers`](./workers.md) and [`automations`](./automations.md), while `scorerDefaults` cascade independently to [`scorers`](./scorers.md).
- **Credentials & governance:** References managed secrets by name only (values are never stored in files), attaches MCP servers and federated cloud roles, and sets outbound network policies.

## Further reading

For more detail on how `factory.yaml` is implemented and configured within Warp Factories, see [Factory definition as code](https://docs.warp.dev/factories/factory-as-code/) in the Warp documentation.
