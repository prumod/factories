# Spec conformance corpus (test fixture)

The acceptance check of the superset rule of spec #326 (ticket #340): definitions written for the Open Factory Spec
(OFS) 0.1 either load and run in this factory, or are rejected with one named reason that #326 records. The tests read
only files in this repository. Nothing is fetched at test time.

## Sources, pinned by commit

| Source | Commit | Where it is vendored | Licence |
|---|---|---|---|
| [warpdotdev/open-factory-spec](https://github.com/warpdotdev/open-factory-spec): the 11 documentation snippets | `a2e08ab586c0c962b19a74cec89781c8bd6f88fa` | `../open-factory-spec/` (see its `README.md`) | MIT, © 2026 Warp (`apps/backend/schemas/open-factory-spec/LICENSE`) |
| [warpdotdev/warp-factory-examples](https://github.com/warpdotdev/warp-factory-examples): `examples/`, 21 trees | `bcf817ab410f8e418128fdf4bc7ba1213c4ab6a2` | `warp-factory-examples/examples/`, unedited | MIT, © 2026 Denver Technologies, Inc. (`warp-factory-examples/LICENSE`) |

`ofs-corpus.test.ts` hashes the vendored Warp files (178 files) against the pinned commit, so an edit to a vendored file
fails the test. To move the pin, copy the new `examples/` folder, update the hash and the commit in
`normalise-warp.ts`, and fix the outcomes the test reports.

## What the corpus holds

- **The spec's 11 snippets** have no example trees in the spec repository. `doc-trees.ts` wraps each into a minimal tree
  (ten trees: the two benchmark snippets belong together). It never edits a snippet. It adds the files around it that the
  snippet names: a Worker, a Runner, a prompt file, an automation that starts a run. The two Blueprint fragments, which
  the spec says belong in `factory.yaml`, are merged into a minimal `factory.yaml`.
- **Warp's 21 examples** are `schemaVersion: v1alpha1` in Warp's own dialect, not OFS 0.1 (Warp's docs say its format
  "implements" the spec). `normalise-warp.ts` turns each into a 0.1 tree. It changes keys only; every prompt and every
  other file is copied byte for byte:

  | Rule | Why |
  |---|---|
  | `schemaVersion` becomes `"0.1"` | Warp declares `v1alpha1`. |
  | `workerRole` is lowercased (`FOREMAN` becomes `foreman`) | The spec's roles are lowercase. |
  | Warp-only keys are dropped: factory `alias` and `credentialStrategy`, `workerDefaults.workerHost`, scorer `selfImprovement` | The spec's schemas reject keys they do not define. |
  | A harness `auth` block whose `source` is not `secret` or `environment` (Warp: `managed`, `managedSecret`) is dropped | The spec has two sources. |
  | A scorer without a `name` gets its folder name | Warp takes a scorer's identity from its folder; the spec wants a `name`. |

  After these rules, all 21 trees pass the OFS schemas. Run it by hand with
  `bun apps/backend/test/corpus/normalise-warp.ts <examples dir> <output dir>`.

## Outcomes

`outcomes.ts` lists, for every definition, `loads` or the exact rejection and the rule behind it. A loader reports the
first problem it meets. When a recorded limitation lifts (for example a core default Runner, #364), the definitions it
held back start to load or meet their next reason: `ofs-corpus.test.ts` fails and names them, and the table is updated
in the same change. `ofs-corpus-run.test.ts` runs every definition that loads, in an application test.

`ofs-conformance.test.ts` is the other half: one rejected definition, with its exact error, for every MUST in the
spec's section 5. Three rows are **deferred** (`deferred: "<reason>"`): M8 (secret values never appear in Factory
files), M11 (every `spawnableBy` name exists) and M12 (`spawnableBy` is absent when a Blueprint exists). Decision 13
rejects every `secrets` and `spawnableBy` key as not supported yet, and that rejection fires before the rule can be
exercised: the M8 row fails the same way for a legal secret name, and the M11 and M12 rows fail the same way for a valid
allowlist. Each deferred row keeps asserting today's named rejection, so the table is complete, but it proves the
feature ban and not the rule. The test reports the deferred ids (32 of the 35 MUSTs are exercised), and a row becomes
exercised when the feature is supported and its row gets an input that reaches the rule. The factory adds no validation
for an unsupported feature.

`our-fixture/` is our own definition with nested Scopes and Gates. It is not from the spec or from Warp: Warp's only
nested-Scope example also needs a Gate on a Scope and events this factory does not run.
