# Design principles

- Keep the core generic. Organization-specific values belong in .prumod-factory/ definitions.
- Keep authority explicit. Credentials, merge rights, and production effects require a declared owner.
- Deny by default. Sandbox network access is blocked except to the core allowlist and configured hosts.
- Preserve the definition boundary. Runs propose definition edits through pull requests and do not rewrite their own rules directly.
- Prefer small, reversible changes. A large architectural change gets a new ADR that explains the migration and risks.
- Make recovery observable. Restarts, waits, retries, and resumed work retain enough state to explain what happened.
- Verify the real artifact. A check should inspect the interface, deployment, or provider behavior that the user will actually use.
- Name compatibility precisely. State whether a claim concerns parsing, schema, structure, runtime behavior, security policy, or migration.
