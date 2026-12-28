export function workerDatabaseUrl(index: number): string {
  return namedDatabaseUrl(`factory_e2e_${index}`);
}

export function namedDatabaseUrl(name: string): string {
  const base = process.env.FACTORY_TEST_DATABASE_URL;
  if (!base) throw new Error("FACTORY_TEST_DATABASE_URL is not set: run under apps/backend/test/with-postgres.sh");
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}
