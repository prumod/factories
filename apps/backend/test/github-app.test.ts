/** The factory's GitHub App identity (src/github-app.ts), with GitHub's token endpoint faked. */
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { appCredentialsFromDir, appTokens, gitHubAppFromDir } from "../src/github-app.js";
import { tmp } from "./fakes.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const CREDENTIALS = { appId: "12345", installationId: 678, privateKey };

/** A stand-in for octokit's request: each call mints the next token, valid for `ttlMs`. */
function fakeGitHub(ttlMs: number) {
  const calls: Array<[string, Record<string, any>]> = [];
  const request = (async (route: string, params: Record<string, any>) => {
    calls.push([route, params]);
    return {
      data: {
        token: `ghs_token_${calls.length}`,
        expires_at: new Date(Date.now() + ttlMs).toISOString(),
        permissions: {},
        repository_selection: "selected",
      },
    };
  }) as any;
  return { request, calls };
}

describe("appTokens", () => {
  test("asks GitHub for an installation token, signed with the App's key, and reuses it while valid", async () => {
    const { request, calls } = fakeGitHub(60 * 60 * 1000);
    const token = appTokens(CREDENTIALS, request);
    expect(await token()).toBe("ghs_token_1");
    expect(await token()).toBe("ghs_token_1");
    expect(calls).toHaveLength(1);
    const [route, params] = calls[0]!;
    expect(route).toBe("POST /app/installations/{installation_id}/access_tokens");
    expect(params.installation_id).toBe(678);
    expect(params.headers.authorization).toMatch(/^bearer ey/); // a JWT: the App's own credential
  });

  test("without a request function, it mints tokens through the default HTTP client", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: "ghs_default",
            expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            permissions: {},
            repository_selection: "selected",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      expect(await appTokens(CREDENTIALS)()).toBe("ghs_default");
      const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.github.com/app/installations/678/access_tokens");
      expect(init.method).toBe("POST");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("mints a new token before the cached one reaches GitHub's one-hour expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { request, calls } = fakeGitHub(60 * 60 * 1000);
      const token = appTokens(CREDENTIALS, request);
      expect(await token()).toBe("ghs_token_1");
      vi.setSystemTime(Date.now() + 58 * 60 * 1000);
      expect(await token()).toBe("ghs_token_1");
      vi.setSystemTime(Date.now() + 2 * 60 * 1000); // 60 minutes after the first mint
      expect(await token()).toBe("ghs_token_2");
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("appCredentialsFromDir", () => {
  /** A directory holding the App's three files, as deploy/github-app/ does. */
  function appDir(
    files: Record<string, string> = { "app-id": "12345\n", "installation-id": "678\n", "private-key.pem": privateKey },
  ): string {
    const dir = tmp("factory-app-");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  }

  test("reads the App's ID, the installation ID and the private key", () => {
    expect(appCredentialsFromDir(appDir())).toEqual(CREDENTIALS);
  });

  test("the installation ID is a positive integer", () => {
    for (const bad of ["", "0", "-3", "6.5", "abc"]) {
      expect(
        () =>
          appCredentialsFromDir(appDir({ "app-id": "12345", "installation-id": bad, "private-key.pem": privateKey })),
        bad,
      ).toThrow("installation-id must hold a positive integer");
    }
  });

  test("a missing file is an error that names it", () => {
    const dir = appDir({ "installation-id": "678", "private-key.pem": privateKey });
    expect(() => appCredentialsFromDir(dir)).toThrow(/app-id/);
  });

  test("an empty App ID is an error", () => {
    expect(() =>
      appCredentialsFromDir(appDir({ "app-id": "\n", "installation-id": "678", "private-key.pem": privateKey })),
    ).toThrow("app-id is empty");
  });
});

describe("gitHubAppFromDir", () => {
  function appDir(installationId?: string): string {
    const dir = tmp("factory-app-");
    writeFileSync(join(dir, "app-id"), "12345\n");
    writeFileSync(join(dir, "private-key.pem"), privateKey);
    if (installationId !== undefined) writeFileSync(join(dir, "installation-id"), installationId);
    return dir;
  }

  test("reads the installation in the installation-id file", () => {
    expect(gitHubAppFromDir(appDir("678\n")).fileInstallation()).toBe(678);
  });

  test("without an installation-id file, it has no file installation and still mints tokens", async () => {
    const { request, calls } = fakeGitHub(60 * 60 * 1000);
    const app = gitHubAppFromDir(appDir(), request);
    expect(app.fileInstallation()).toBeNull();
    expect(await app.tokens(910)()).toBe("ghs_token_1");
    expect(calls[0]![1].installation_id).toBe(910);
  });

  test("an installation-id file that holds no positive integer is an error", () => {
    expect(() => gitHubAppFromDir(appDir("abc")).fileInstallation()).toThrow(
      "installation-id must hold a positive integer",
    );
  });

  test("a missing App file is an error that names it", () => {
    const dir = tmp("factory-app-");
    writeFileSync(join(dir, "private-key.pem"), privateKey);
    expect(() => gitHubAppFromDir(dir)).toThrow(/app-id/);
  });

  test("looks up an installation's account name with the App's own credentials", async () => {
    const calls: Array<[string, Record<string, any>]> = [];
    const request = (async (route: string, params: Record<string, any>) => {
      calls.push([route, params]);
      return { data: { account: { login: "example-org" } } };
    }) as any;
    expect(await gitHubAppFromDir(appDir(), request).accountName(678)).toBe("example-org");
    const [route, params] = calls[0]!;
    expect(route).toBe("GET /app/installations/{installation_id}");
    expect(params.installation_id).toBe(678);
    expect(params.headers.authorization).toMatch(/^bearer ey/);
  });

  test("names the App's slug with the App's own JWT, for the URL of its install page", async () => {
    const calls: Array<[string, Record<string, any>]> = [];
    const request = (async (route: string, params: Record<string, any>) => {
      calls.push([route, params]);
      return { data: { slug: "example-app" } };
    }) as any;
    expect(await gitHubAppFromDir(appDir(), request).slug()).toBe("example-app");
    expect(calls[0]![0]).toBe("GET /app");
    expect(calls[0]![1].headers.authorization).toMatch(/^bearer ey/);
  });

  test("a slug GitHub does not name fails", async () => {
    const request = (async () => ({ data: {} })) as any;
    await expect(gitHubAppFromDir(appDir(), request).slug()).rejects.toThrow("no slug");
  });

  test("an enterprise installation's account name is its slug", async () => {
    const request = (async () => ({ data: { account: { slug: "example-enterprise" } } })) as any;
    expect(await gitHubAppFromDir(appDir(), request).accountName(678)).toBe("example-enterprise");
  });

  test("a lookup that GitHub does not answer in time fails", async () => {
    const request = ((_route: string, params: Record<string, any>) =>
      new Promise((_resolve, reject) => {
        params.request.signal.addEventListener("abort", () => reject(params.request.signal.reason));
      })) as any;
    await expect(gitHubAppFromDir(appDir(), request, 5).accountName(678)).rejects.toThrow();
  });

  test("lists every repository the installation can see, page by page, with the installation's own token", async () => {
    const all = Array.from({ length: 250 }, (_, i) => `acme/repo-${String(i).padStart(3, "0")}`);
    const calls: Array<[string, Record<string, any>]> = [];
    const request = (async (route: string, params: Record<string, any>) => {
      calls.push([route, params]);
      if (route.startsWith("POST /app/installations/")) {
        return {
          data: {
            token: "ghs_installation",
            expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            permissions: {},
            repository_selection: "selected",
          },
        };
      }
      const page = all.slice((params.page - 1) * params.per_page, params.page * params.per_page);
      return {
        data: {
          total_count: all.length,
          repositories: page.map((name) => ({ id: all.indexOf(name) + 1, full_name: name })),
        },
      };
    }) as any;

    expect((await gitHubAppFromDir(appDir(), request).installationRepositories(678)).map((repo) => repo.name)).toEqual(
      all,
    );

    const listings = calls.filter(([route]) => route === "GET /installation/repositories");
    expect(listings.map(([, params]) => params.page)).toEqual([1, 2, 3]);
    expect(listings.every(([, params]) => params.headers.authorization === "bearer ghs_installation")).toBe(true);
  });

  test("a listing GitHub refuses fails", async () => {
    const request = (async (route: string) => {
      if (route.startsWith("POST "))
        return {
          data: {
            token: "ghs_installation",
            expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            permissions: {},
            repository_selection: "selected",
          },
        };
      throw new Error("Server Error");
    }) as any;
    await expect(gitHubAppFromDir(appDir(), request).installationRepositories(678)).rejects.toThrow("Server Error");
  });
});
