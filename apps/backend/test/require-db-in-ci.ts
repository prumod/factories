/**
 * Vitest global setup: in CI the database tests must run, not skip. Without FACTORY_TEST_DATABASE_URL
 * every `dbTest` becomes `test.skip` and CI stays green while it proves nothing about Postgres.
 * Run the suite with `bun run test` (it uses test/with-postgres.sh).
 */
export default function setup(): void {
  if (process.env.CI && !process.env.FACTORY_TEST_DATABASE_URL) {
    throw new Error("CI is set but FACTORY_TEST_DATABASE_URL is not: run the tests with `bun run test`.");
  }
}
