# Test purge analysis

Analysis window 2026-12-20T14:01:48.848Z through 2026-12-27T14:01:48.848Z.

## Baseline

- The repository contains 127 backend and browser test files.
- The latest successful backend CI run exercised 96 files and 2,652 tests. Its test phase took 197.45 seconds. The TypeScript job took 4 minutes 17 seconds wall time and the E2E job took 2 minutes 53 seconds.
- Twelve validation workflows ran in the requested seven-day window. All 12 passed.
- In the 30-day GitHub Actions sample, 87 of 100 validation runs passed, 7 failed and 6 were cancelled. The cancelled runs were superseded or interrupted pull-request runs.
- A local ten-run baseline could not be completed in this checkout. `with-postgres.sh` starts PostgreSQL in Docker, but this sandbox cannot reach Docker-published loopback ports. A direct run was also stopped after competing worktree test processes made its result non-representative.

## Good tests

The recent failures and merged fixes show that the suite catches real regressions.

- `test/check-core.test.ts` caught a filesystem hook timeout under CI load. The test exercises the core/definition boundary used by the production guard.
- `test/core-split.test.ts` caught the same load-sensitive setup failure while checking that a protected-core violation fails and then passes after removal.
- The 0.1 transition and verification tests added in the last month cover protected paths, tamper findings, fix-credit limits, Gate visits and grading. Their assertions exercise run outcomes at the application boundary.
- The E2E suite caught TypeScript/Web API incompatibilities during dependency upgrades before those changes could merge.

## Purge decision

No test is marked for deletion. The available evidence does not identify tests that are inert, duplicate type checking, framework-only, or assertions for removed behavior. Deleting any of the boundary and conformance tests would remove coverage that has caught production-facing regressions.

The actionable maintenance items are performance and isolation work.

1. Make `check-core.test.ts` and `core-split.test.ts` setup tolerate the documented CI filesystem contention, or move their repository-copy fixture to the runner's fast temporary filesystem.
2. Keep dependency upgrades paired with the existing TypeScript and E2E checks. The 30-day failures show these checks catch real compatibility breaks.
3. Re-run the ten-iteration baseline on a host where Docker-published loopback ports are reachable. Record per-run duration and flake count before changing coverage.

## Before and after

This analysis makes no test deletions. The inventory is 127 files and 2,652 tests in the latest backend CI run both before and after, so the measured reduction is zero. That is intentional because the evidence supports retaining the current coverage.
