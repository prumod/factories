/** The factory's Code host connections at start: the one-time import of the installation-id file, and each connection's token. */
import { randomBytes } from "node:crypto";

import type { CodeHostConnection, ConnectionDraft, RegistryStore } from "./db.js";
import { errorMessage } from "./definition-source.js";
import type { GitHubApp, TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";

/**
 * The account name of `installationId`, or null when GitHub cannot tell it. A failed lookup never
 * stops a start or a connect.
 */
async function lookUpAccountName(app: GitHubApp, installationId: number): Promise<string | null> {
  try {
    return await app.accountName(installationId);
  } catch (error) {
    getLogger("factory").warning(
      `could not look up the account of installation ${installationId}: ${errorMessage(error)}`,
    );
    return null;
  }
}

/**
 * With no stored connection, stores the installation in the installation-id file as the first one.
 * A failed lookup of its account name leaves the name unset and never stops the start. Returns the
 * stored connections, oldest first.
 */
export async function importInstallationFile(db: RegistryStore, app: GitHubApp): Promise<Array<CodeHostConnection>> {
  const stored = await db.codeHostConnections();
  if (stored.length > 0) return stored;
  const installation_id = app.fileInstallation();
  if (installation_id === null) return [];
  await db.addCodeHostConnection({
    kind: "github",
    installation_id,
    account_name: await lookUpAccountName(app, installation_id),
  });
  return db.codeHostConnections();
}

/** The connection's token source. Without a connection, every GitHub call fails and says why. */
export function connectionTokens(app: GitHubApp, connection: CodeHostConnection | undefined): TokenSource {
  if (connection) return app.tokens(connection.installation_id);
  return async () => {
    throw new Error(
      "no GitHub connection: the App's settings directory has no installation-id file and the database holds no Code host connection",
    );
  };
}

/**
 * The store and the GitHub token of a starting factory. The database opens, migrates and imports the
 * installation-id file on the first use of either, so a start refused before that touches no database.
 */
export function connectOnDemand<D extends RegistryStore & { migrate(): Promise<void>; close(): Promise<void> }>(
  openDb: () => D,
  app: GitHubApp,
) {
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

/** How long the owner may take on GitHub's install page before the draft expires. */
export const DRAFT_TTL_MS = 15 * 60_000;

/** The owner's connect flow: a draft the factory keeps while the owner is on GitHub, and the connection it ends in. */
export interface Connector {
  /**
   * Keeps a draft for `ownerLogin` and returns the URL of the App's install page. The only value in
   * the URL is the draft's opaque id, as `state`. Rejects when GitHub cannot name the App.
   */
  start(ownerLogin: string): Promise<string>;
  /**
   * Keeps a draft for `ownerLogin` and returns the local URL that syncs installations the owner
   * already has on GitHub (for accounts where the App is already installed).
   */
  startSync(ownerLogin: string): Promise<string>;
  /** The draft, unless `id` is unknown or has expired. */
  draft(id: string): Promise<ConnectionDraft | null>;
  /** Stores the connection to `installationId` (an installation already stored keeps its row) and deletes the draft. */
  complete(draft: ConnectionDraft, installationId: number): Promise<CodeHostConnection>;
  /** Stores a connection for each installation (existing rows are kept) and deletes the draft. */
  completeAll(draft: ConnectionDraft, installationIds: Array<number>): Promise<Array<CodeHostConnection>>;
  /** Deletes the draft without storing anything. */
  discard(draft: ConnectionDraft): Promise<void>;
}

export function createConnector({
  db,
  app,
  webUrl,
  now = () => new Date(),
}: {
  db: RegistryStore;
  app: GitHubApp;
  webUrl: string;
  now?: () => Date;
}): Connector {
  const createDraft = async (owner_login: string) => {
    const id = randomBytes(24).toString("base64url");
    await db.addConnectionDraft({ id, owner_login, expires_at: new Date(now().getTime() + DRAFT_TTL_MS) });
    return id;
  };
  const storeConnection = async (installation_id: number) =>
    db.addCodeHostConnection({
      kind: "github",
      installation_id,
      account_name: await lookUpAccountName(app, installation_id),
    });
  return {
    async start(owner_login) {
      const slug = await app.slug();
      const id = await createDraft(owner_login);
      const url = new URL(`${webUrl}/apps/${encodeURIComponent(slug)}/installations/new`);
      url.searchParams.set("state", id);
      return url.toString();
    },
    async startSync(owner_login) {
      const id = await createDraft(owner_login);
      return `/auth/github-app/sync?state=${encodeURIComponent(id)}`;
    },
    draft: (id) => db.connectionDraft(id, now()),
    async complete(draft, installation_id) {
      const connection = await storeConnection(installation_id);
      await db.deleteConnectionDraft(draft.id);
      return connection;
    },
    async completeAll(draft, installationIds) {
      const connections: Array<CodeHostConnection> = [];
      for (const installation_id of installationIds) connections.push(await storeConnection(installation_id));
      await db.deleteConnectionDraft(draft.id);
      return connections;
    },
    discard: (draft) => db.deleteConnectionDraft(draft.id),
  };
}
