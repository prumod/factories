/** The factory's Code host connections at start: the one-time import of the installation-id file, and each connection's token. */
import type { CodeHostConnection, RegistryStore } from "./db.js";
import { errorMessage } from "./definition-source.js";
import type { GitHubApp, TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";

/**
 * With no stored connection, stores the installation in the installation-id file as the first one.
 * A failed lookup of its account name leaves the name unset and never stops the start. Returns the
 * stored connections, oldest first.
 */
export async function importInstallationFile(db: RegistryStore, app: GitHubApp): Promise<CodeHostConnection[]> {
  const stored = await db.codeHostConnections();
  if (stored.length > 0) return stored;
  const installation_id = app.fileInstallation();
  if (installation_id === null) return [];
  let account_name: string | null = null;
  try {
    account_name = await app.accountName(installation_id);
  } catch (e) {
    getLogger("factory").warning(`could not look up the account of installation ${installation_id}: ${errorMessage(e)}`);
  }
  await db.addCodeHostConnection({ kind: "github", installation_id, account_name });
  return db.codeHostConnections();
}

/** The connection's token source. Without a connection, every GitHub call fails and says why. */
export function connectionTokens(app: GitHubApp, connection: CodeHostConnection | undefined): TokenSource {
  if (connection) return app.tokens(connection.installation_id);
  return async () => {
    throw new Error("no GitHub connection: the App's settings directory has no installation-id file and the database holds no Code host connection");
  };
}

/**
 * The store and the GitHub token of a starting factory. The database opens, migrates and imports the
 * installation-id file on the first use of either, so a start refused before that touches no database.
 */
export function connectOnDemand<D extends RegistryStore & { migrate(): Promise<void>; close(): Promise<void> }>(openDb: () => D, app: GitHubApp) {
  let db: D | null = null;
  let connected: Promise<{ db: D; tokens: TokenSource }> | null = null;
  const connect = () =>
    (connected ??= (async () => {
      const opened = (db = openDb());
      await opened.migrate();
      // Every factory uses the oldest connection until repositories are registered on their own.
      const [connection] = await importInstallationFile(opened, app);
      return { db: opened, tokens: connectionTokens(app, connection) };
    })());
  return {
    tokens: (async () => (await connect()).tokens()) satisfies TokenSource,
    db: async () => (await connect()).db,
    close: async () => void (await db?.close()),
  };
}
