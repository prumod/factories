# Open Factory Spec 0.1 schemas (vendored)

The nine JSON Schemas (draft 2020-12) of the Open Factory Spec, copied **unedited** from
<https://github.com/warpdotdev/open-factory-spec> at commit
[`a2e08ab586c0c962b19a74cec89781c8bd6f88fa`](https://github.com/warpdotdev/open-factory-spec/tree/a2e08ab586c0c962b19a74cec89781c8bd6f88fa/schemas)
(`schemas/*.schema.json`, plus its MIT `LICENSE`, © 2026 Warp).

- Do not edit these files. Our own keys go in an overlay applied on top of a copy of them in memory (ticket #328), so a
  later upstream change is a plain replacement of these files. The test `apps/backend/test/open-factory-spec.test.ts`
  pins each file's SHA-256 and fails on any edit; replacing the files means updating those hashes and this commit.
- The schemas have no `$id` and `$ref` one another by file name (`common.schema.json#/$defs/...`): register each
  document under its file name (`<name>.schema.json`). They need Ajv with `strict: false`.
- They live in `apps/backend/schemas/` because the Dockerfile and `CORE_FILES` (`apps/backend/src/config.ts`) already
  ship that folder with the core, and `scripts/validate.sh` already checks every `.json` under it.
- The documentation examples that the test validates are in `apps/backend/test/open-factory-spec/` (same commit).
