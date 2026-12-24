import { randomBytes } from "node:crypto";

import type { CodeHostConnection, ConnectionDraft, RegistryStore } from "./db.js";
import { errorMessage } from "./definition-source.js";
import type { GitHubApp, TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";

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

export function connectionTokens(app: GitHubApp, connection: CodeHostConnection | undefined): TokenSource {
  if (connection) return app.tokens(connection.installation_id);
  return async () => {
    throw new Error(
      "no GitHub connection: the App's settings directory has no installation-id file and the database holds no Code host connection",
    );
  };
}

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
      const [connection] = await importInstallationFile(opened, app);
      return { db: opened, tokens: connectionTokens(app, connection) };
    })());
  return {
    tokens: (async () => (await connect()).tokens()) satisfies TokenSource,
    db: async () => (await connect()).db,
    close: async () => void (await db?.close()),
  };
}

export const DRAFT_TTL_MS = 15 * 60_000;

export interface Connector {
  start(ownerLogin: string): Promise<string>;
  startSync(ownerLogin: string): Promise<string>;
  draft(id: string): Promise<ConnectionDraft | null>;
  complete(draft: ConnectionDraft, installationId: number): Promise<CodeHostConnection>;
  completeAll(draft: ConnectionDraft, installationIds: Array<number>): Promise<Array<CodeHostConnection>>;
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
