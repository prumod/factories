export default function setup(): void {
  if (process.env.CI && !process.env.FACTORY_TEST_DATABASE_URL) {
    throw new Error("CI is set but FACTORY_TEST_DATABASE_URL is not: run the tests with `bun run test`.");
  }
}
