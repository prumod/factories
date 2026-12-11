# Open Factory Spec 0.1 documentation (test fixture)

`upstream-README.md` (the upstream `README.md`, renamed so it does not clash with this file) and `docs/*.md` are copied
**unedited** from <https://github.com/warpdotdev/open-factory-spec> at commit
`a2e08ab586c0c962b19a74cec89781c8bd6f88fa`. They hold the spec's only examples: eleven fenced snippets.
`apps/backend/test/open-factory-spec.test.ts` validates them against the vendored schemas in
`apps/backend/schemas/open-factory-spec/` and pins each file's SHA-256. The license is the one in that folder (MIT).

They live under `test/` because they are test data, not core code: they name models and images
(`claude-sonnet-4-6`, `node:22-bookworm`) that `scripts/check-core.sh` forbids in the core.
