# Packages

Copy this shape for each package under `packages/<name>/`:

```text
packages/<name>/
  index.ts       # entry point; keep the interface small
  client.ts      # optional additional entry point
  lib/           # implementation
  tests/         # tests and private test fixtures
```

Import only through a package's entry points (its root files). Run `bun run lint:boundaries` to check the rule. Avoid barrel files that re-export a whole subtree through one index; expose several small entry points instead.

**Entry-point seam.** Code outside a package may import its root files only. Files inside subfolders are private to the package.

**Internal freedom.** A package's implementation may import its own files freely. A package may depend on another package only through that package's root files.

**Tests use the interface.** Tests may import package entry points and their own package's `tests/` fixtures. They may not import implementation files from any package, including their own.

**No cycles.** Dependencies must not form a cycle.
