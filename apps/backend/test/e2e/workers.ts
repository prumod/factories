/**
 * The database of one Playwright worker in the dashboard E2E suite (apps/browser/e2e/world.ts). Each worker's
 * server and seeded specs use `factory_e2e_<index>` on the throwaway Postgres that test/with-postgres.sh starts.
 * This file is under test/, where the core check allows reading FACTORY_TEST_DATABASE_URL.
 */
export function workerDatabaseUrl(index: number): string {
  const base = process.env.FACTORY_TEST_DATABASE_URL;
  if (!base) throw new Error("FACTORY_TEST_DATABASE_URL is not set: run under apps/backend/test/with-postgres.sh");
  const url = new URL(base);
  url.pathname = `/factory_e2e_${index}`;
  return url.toString();
}
