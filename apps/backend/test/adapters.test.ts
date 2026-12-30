import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import {
  lastAssignment,
  GitHub,
  GitHubError,
  GitHubIncidents,
  GitHubIntake,
  splitRef,
} from "../src/adapters/github.js";
import type { GitHubApi, Params, RequestOptions, TimelineEvent } from "../src/adapters/github.js";
import type { IncidentIssue } from "../src/ctx.js";
import { CommentRejectedError, marker, markerKey } from "../src/adapters/intake.js";
import { cutSlackText, NullNotifier, SlackNotifier } from "../src/adapters/notify.js";

test("marker round trip", () => {
  const body = `Question for you\n\n${marker("gate-notice:run-1")}`;
  expect(markerKey(body)).toBe("gate-notice:run-1");
  expect(markerKey("no marker")).toBeNull();
});

test("split ref", () => {
  expect(splitRef("prumod/factory-test#12")).toEqual(["prumod/factory-test", 12]);
  expect(() => splitRef("not-a-ref")).toThrow();
});

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Array<Buffer> = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

test("slack payload names the run", async () => {
  const received: Array<unknown> = [];
  const server = createServer((req, res) => {
    void readBody(req).then((body) => {
      received.push(JSON.parse(body));
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => {
    server.listen(0, "127.0.0.1", r);
  });
  try {
    const { port } = server.address() as AddressInfo;
    await new SlackNotifier(`http://127.0.0.1:${port}/slack`).notify(
      "ESCALATED",
      "run-42",
      "o/r#1",
      "https://example.invalid/1",
      "needs a human",
    );
  } finally {
    server.close();
  }
  expect(received.length).toBeGreaterThan(0);
  expect(JSON.stringify(received[0])).toContain("run-42");
});

const LABELS = new Set(["factory:Acme"]);
const ASSIGNEES = new Set(["acme-bot"]);

function assignedWithLabel(
  events: Parameters<typeof lastAssignment>[0],
  assignees: Set<string>,
  labels: Set<string>,
): boolean {
  return (
    lastAssignment(events, {
      assignees,
      labels,
      authors: new Set(),
      exclude: { assignees: new Set(), labels: new Set(), authors: new Set() },
    }) !== null
  );
}

function ev(
  kind: string,
  kw: { label?: string; assignee?: string; actor_type?: string; at?: string } = {},
): TimelineEvent {
  const e: TimelineEvent = {
    event: kind,
    actor: { type: kw.actor_type ?? "User" },
    created_at: kw.at ?? "2026-01-02T00:00:00Z",
  };
  if (kw.label !== undefined) e.label = { name: kw.label };
  if (kw.assignee !== undefined) e.assignee = { login: kw.assignee };
  return e;
}

test("label then assign triggers", () => {
  expect(
    assignedWithLabel(
      [ev("labeled", { label: "factory:Acme" }), ev("assigned", { assignee: "acme-bot" })],
      ASSIGNEES,
      LABELS,
    ),
  ).toBe(true);
});

test("assign before label triggers", () => {
  expect(
    assignedWithLabel(
      [ev("assigned", { assignee: "acme-bot" }), ev("labeled", { label: "factory:Acme" })],
      ASSIGNEES,
      LABELS,
    ),
  ).toBe(true);
});

test("a label removed after the assignment does not trigger", () => {
  expect(
    assignedWithLabel(
      [
        ev("assigned", { assignee: "acme-bot" }),
        ev("labeled", { label: "factory:Acme" }),
        ev("unlabeled", { label: "factory:Acme" }),
      ],
      ASSIGNEES,
      LABELS,
    ),
  ).toBe(false);
});

test("filters combine with AND", () => {
  expect(
    assignedWithLabel([ev("labeled", { label: "other" }), ev("assigned", { assignee: "acme-bot" })], ASSIGNEES, LABELS),
  ).toBe(false);
  expect(
    assignedWithLabel(
      [ev("labeled", { label: "factory:Acme" }), ev("assigned", { assignee: "someone" })],
      ASSIGNEES,
      LABELS,
    ),
  ).toBe(false);
  expect(
    assignedWithLabel(
      [
        ev("labeled", { label: "factory:Acme" }),
        ev("unlabeled", { label: "factory:Acme" }),
        ev("assigned", { assignee: "acme-bot" }),
      ],
      ASSIGNEES,
      LABELS,
    ),
  ).toBe(false);
});

test("assignment by a bot does not trigger", () => {
  expect(
    assignedWithLabel(
      [ev("labeled", { label: "factory:Acme" }), ev("assigned", { assignee: "acme-bot", actor_type: "Bot" })],
      ASSIGNEES,
      LABELS,
    ),
  ).toBe(false);
});

type Issue = ReturnType<typeof issue>;

class FakeGitHub implements GitHubApi {
  calls: Array<[string, Params | undefined]> = [];
  requests: Array<[string, string, RequestOptions | undefined]> = [];
  constructor(
    public issues: Array<Issue>,
    public events: Record<number, Array<TimelineEvent>>,
    public comments: Record<number, Array<any>> = {},
    public replies: Array<any> = [],
  ) {}

  async paged(path: string, params?: Params): Promise<Array<any>> {
    this.calls.push([path, params]);
    if (path.endsWith("/events")) return this.events[Number(path.split("/").at(-2))]!;
    if (path.endsWith("/comments")) return this.comments[Number(path.split("/").at(-2))] ?? [];
    return this.issues.filter((i) => params && i.assignees.some(({ login }) => login === params.assignee));
  }

  async text(path: string): Promise<string> {
    throw new Error(`adapters.test: no text route for ${path}`);
  }

  async json(method: string, path: string, opts?: RequestOptions): Promise<any> {
    this.requests.push([method, path, opts]);
    return this.replies.shift();
  }
}

function issue(n: number, labels: Array<string>, assignees: Array<string>) {
  return {
    number: n,
    title: `t${n}`,
    body: "",
    html_url: `https://example.test/${n}`,
    state: "open",
    created_at: "2026-01-01T00:00:00Z",
    user: { login: "author" },
    labels: labels.map((name) => ({ name })),
    assignees: assignees.map((login) => ({ login })),
  };
}

test("intake polls only the configured repo and qualifying issues", async () => {
  const gh = new FakeGitHub(
    [
      issue(1, ["factory:Acme"], ["acme-bot"]),
      issue(2, ["other"], ["acme-bot"]),
      issue(3, ["factory:Acme"], ["acme-bot"]),
    ],
    {
      1: [ev("labeled", { label: "factory:Acme" }), ev("assigned", { assignee: "acme-bot" })],
      3: [ev("assigned", { assignee: "acme-bot" }), ev("labeled", { label: "factory:Acme" })],
    },
  );
  const tickets = await new GitHubIntake(gh, "acme/api", [
    { name: "route", event: "issue_assigned", assignees: ["acme-bot"], labels: ["factory:Acme"], authors: [] },
  ]).poll();
  expect(tickets.map(([a, t]) => [a, t.ref])).toEqual([
    ["route", "acme/api#1"],
    ["route", "acme/api#3"],
  ]);
  expect(gh.calls.every(([path]) => path.startsWith("/repos/acme/api/"))).toBe(true);
});

test("each issue goes to the first trigger whose label it carries", async () => {
  const gh = new FakeGitHub(
    [issue(1, ["bug"], ["acme-bot"]), issue(2, ["feature"], ["acme-bot"]), issue(3, ["bug", "feature"], ["acme-bot"])],
    {
      1: [ev("labeled", { label: "bug" }), ev("assigned", { assignee: "acme-bot" })],
      2: [ev("labeled", { label: "feature" }), ev("assigned", { assignee: "acme-bot" })],
      3: [
        ev("labeled", { label: "bug" }),
        ev("labeled", { label: "feature" }),
        ev("assigned", { assignee: "acme-bot" }),
      ],
    },
  );
  const intake = new GitHubIntake(gh, "acme/api", [
    { name: "bug", event: "issue_assigned", assignees: ["acme-bot"], labels: ["bug"], authors: [] },
    { name: "feature", event: "issue_assigned", assignees: ["acme-bot"], labels: ["feature"], authors: [] },
  ]);
  expect((await intake.poll()).map(([a, t]) => [a, t.number])).toEqual([
    ["bug", 1],
    ["feature", 2],
    ["bug", 3],
  ]);
});

describe("gaps: intake", () => {
  const bot = [ev("labeled", { label: "bug" }), ev("assigned", { assignee: "acme-bot" })];

  test("a pull request is skipped even when it qualifies", async () => {
    const pr = { ...issue(1, ["bug"], ["acme-bot"]), pull_request: {} };
    const gh = new FakeGitHub([pr], { 1: bot });
    expect(
      await new GitHubIntake(gh, "acme/api", [
        { name: "bug", event: "issue_assigned", assignees: ["acme-bot"], labels: ["bug"], authors: [] },
      ]).poll(),
    ).toEqual([]);
  });

  test("a ticket carries the time of the latest qualifying assignment, so a reassignment shows on the next poll", async () => {
    const events = [
      ev("labeled", { label: "bug" }),
      ev("assigned", { assignee: "acme-bot", at: "2026-01-02T00:00:00Z" }),
    ];
    const gh = new FakeGitHub([issue(1, ["bug"], ["acme-bot"])], { 1: events });
    const intake = new GitHubIntake(gh, "acme/api", [
      { name: "bug", event: "issue_assigned", assignees: ["acme-bot"], labels: ["bug"], authors: [] },
    ]);
    expect((await intake.poll())[0]![1].assigned_at).toBe("2026-01-02T00:00:00Z");
    events.push(
      ev("unassigned", { assignee: "acme-bot" }),
      ev("assigned", { assignee: "acme-bot", at: "2026-01-03T00:00:00Z" }),
    );
    expect((await intake.poll())[0]![1].assigned_at).toBe("2026-01-03T00:00:00Z");
  });

  test("an issue that did not qualify is checked again on the next poll", async () => {
    const gh = new FakeGitHub([issue(1, ["bug"], ["acme-bot"])], { 1: [ev("assigned", { assignee: "acme-bot" })] });
    const intake = new GitHubIntake(gh, "acme/api", [
      { name: "bug", event: "issue_assigned", assignees: ["acme-bot"], labels: ["bug"], authors: [] },
    ]);
    await intake.poll();
    await intake.poll();
    expect(gh.calls.filter(([p]) => p.endsWith("/events"))).toHaveLength(2);
  });

  test("an issue assigned to two listed logins is listed once, with the filters of its trigger", async () => {
    const gh = new FakeGitHub([issue(1, ["bug"], ["a-bot", "b-bot"])], {
      1: [ev("labeled", { label: "bug" }), ev("assigned", { assignee: "b-bot" })],
    });
    const out = await new GitHubIntake(gh, "acme/api", [
      { name: "bug", event: "issue_assigned", assignees: ["b-bot", "a-bot"], labels: ["bug"], authors: [] },
    ]).poll();
    expect(out.map(([a, t]) => [a, t.number])).toEqual([["bug", 1]]);
    expect(gh.calls.filter(([p]) => !p.endsWith("/events")).map(([, params]) => params?.assignee)).toEqual([
      "a-bot",
      "b-bot",
    ]);
  });

  test("poll lists open issues by login, oldest first, and returns tickets without comments", async () => {
    const gh = new FakeGitHub([issue(1, ["bug"], ["acme-bot"])], { 1: bot });
    const [[, ticket]] = (await new GitHubIntake(gh, "acme/api", [
      { name: "bug", event: "issue_assigned", assignees: ["acme-bot"], labels: ["bug"], authors: [] },
    ]).poll()) as [[string, any]];
    expect(gh.calls[0]).toEqual([
      "/repos/acme/api/issues",
      { state: "open", assignee: "acme-bot", sort: "created", direction: "asc" },
    ]);
    expect(ticket).toEqual({
      source: "github",
      ref: "acme/api#1",
      repo: "acme/api",
      number: 1,
      title: "t1",
      body: "",
      url: "https://example.test/1",
      author: "author",
      labels: ["bug"],
      state: "open",
      created_at: "2026-01-01T00:00:00Z",
      assigned_at: "2026-01-02T00:00:00Z",
      comments: [],
    });
  });

  test("get marks factory comments", async () => {
    const gh = new FakeGitHub(
      [],
      {},
      {
        7: [
          { id: 1, user: { login: "h" }, body: "hello", created_at: "t1" },
          { id: 2, user: null, body: `hi\n\n${marker("k")}`, created_at: "t2" },
          { id: 3, body: null, created_at: "t3" },
        ],
      },
      [issue(7, ["bug"], [])],
    );
    const t = await new GitHubIntake(gh, "acme/api", []).get("acme/api#7");
    expect(gh.requests[0]).toEqual(["GET", "/repos/acme/api/issues/7", undefined]);
    expect(t.comments.map((c) => [c.id, c.author, c.from_factory])).toEqual([
      [1, "h", false],
      [2, "", true],
      [3, "", false],
    ]);
  });

  test("get does not take a person's comment quoting a marker for the factory's", async () => {
    const gh = new FakeGitHub(
      [],
      {},
      {
        7: [
          { id: 1, user: { login: "h" }, body: `Our footer is \`${marker("k")}\`, see above.`, created_at: "t1" },
          { id: 2, user: { login: "f" }, body: `answer\n\n${marker("k")}\n`, created_at: "t2" },
        ],
      },
      [issue(7, ["bug"], [])],
    );
    const t = await new GitHubIntake(gh, "acme/api", []).get("acme/api#7");
    expect(t.comments.map((c) => [c.id, c.from_factory])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  test("get marks a bot account's comment, so a gate does not take it for a person's reply", async () => {
    const gh = new FakeGitHub(
      [],
      {},
      {
        7: [
          { id: 1, user: { login: "h", type: "User" }, body: "a person", created_at: "t1" },
          { id: 2, user: { login: "ci-app[bot]", type: "Bot" }, body: "a bot", created_at: "t2" },
        ],
      },
      [issue(7, ["bug"], [])],
    );
    const t = await new GitHubIntake(gh, "acme/api", []).get("acme/api#7");
    expect(t.comments.map((c) => [c.author, c.from_bot])).toEqual([
      ["h", false],
      ["ci-app[bot]", true],
    ]);
  });

  test("get keeps the author association of a comment, so a gate can tell an Owner or a Member from anyone else", async () => {
    const gh = new FakeGitHub(
      [],
      {},
      {
        7: [
          {
            id: 1,
            user: { login: "h", type: "User" },
            body: "the owner",
            created_at: "t1",
            author_association: "OWNER",
          },
          { id: 2, user: { login: "g", type: "User" }, body: "a passer-by", created_at: "t2" },
        ],
      },
      [issue(7, ["bug"], [])],
    );
    const t = await new GitHubIntake(gh, "acme/api", []).get("acme/api#7");
    expect(t.comments.map((c) => [c.author, c.author_association])).toEqual([
      ["h", "OWNER"],
      ["g", undefined],
    ]);
  });

  test("comment returns the URL of an existing comment with the same key and posts nothing", async () => {
    const gh = new FakeGitHub(
      [],
      {},
      { 7: [{ id: 1, body: `x ${marker("k1")}`, html_url: "https://c/1", user: { type: "Bot" } }] },
    );
    expect(await new GitHubIntake(gh, "acme/api", []).comment("acme/api#7", "k1", "text")).toBe("https://c/1");
    expect(gh.requests).toEqual([]);
  });

  test("comment posts the body followed by the marker when the key is new", async () => {
    const gh = new FakeGitHub([], {}, { 7: [{ id: 1, body: marker("other"), html_url: "https://c/1" }] }, [
      { html_url: "https://c/2" },
    ]);
    expect(await new GitHubIntake(gh, "acme/api", []).comment("acme/api#7", "k1", "text")).toBe("https://c/2");
    expect(gh.requests).toEqual([
      [
        "POST",
        "/repos/acme/api/issues/7/comments",
        { json: { body: "text\n\n<!-- factory:k1 -->" }, landed: expect.any(Function) },
      ],
    ]);
  });
});

describe("a comment posted through the GitHub client lands once", () => {
  type Stored = { id: number; body: string; html_url: string; user: { type: string }; updated_at: string };

  const NOW = new Date("2026-06-01T12:00:00Z");
  const LONG_AGO = "2026-01-01T00:00:00Z";

  /** A comment on the issue; `user` is who wrote it. */
  const comment = (id: number, body: string, user = "Bot", updated_at = LONG_AGO): Stored => ({
    id,
    body,
    html_url: `https://c/${id}`,
    user: { type: user },
    updated_at,
  });

  /**
   * An issue's comment thread behind GitHub's REST paths: pages of 100 and the `since` filter on the comment's update time.
   * `outcomes` says how each POST ends once it is stored; `failGets` maps the number of a GET (from 1) to the status it answers.
   */
  function issue(
    outcomes: Array<"ok" | "lost" | "unavailable" | "dropped" | "unauthorized" | "throttled">,
    opts: { seed?: Array<Stored>; failGets?: Record<number, number> } = {},
  ) {
    const stored: Array<Stored> = [...(opts.seed ?? [])];
    let posts = 0;
    let gets = 0;
    const fetchFake = (async (url: URL, init: RequestInit) => {
      if (init.method === "GET") {
        gets++;
        const failure = opts.failGets?.[gets];
        if (failure !== undefined) return new Response("Not Found", { status: failure });
        const since = url.searchParams.get("since");
        const page = Number(url.searchParams.get("page") ?? 1);
        const perPage = Number(url.searchParams.get("per_page") ?? 30);
        const visible = stored.filter((c) => since === null || Date.parse(c.updated_at) >= Date.parse(since));
        return new Response(JSON.stringify(visible.slice((page - 1) * perPage, page * perPage)), { status: 200 });
      }
      posts++;
      const outcome = outcomes.shift() ?? "ok";
      if (outcome === "unauthorized") return new Response("Bad credentials", { status: 401 });
      if (outcome === "throttled")
        return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit. Please wait." }), {
          status: 422,
        });
      const body = JSON.parse(String(init.body)).body as string;
      const posted = comment(stored.length + 1, body, "Bot", NOW.toISOString());
      if (outcome === "dropped") throw Object.assign(new TypeError("fetch failed"), { name: "TypeError" });
      stored.push(posted);
      if (outcome === "lost") throw Object.assign(new TypeError("fetch failed"), { name: "TypeError" });
      if (outcome === "unavailable") return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify(posted), { status: 201 });
    }) as unknown as typeof fetch;
    const gh = new GitHub(async () => "tok", { fetch: fetchFake, sleep: async () => undefined });
    return { stored, intake: new GitHubIntake(gh, "acme/api", [], { now: () => NOW }), posts: () => posts };
  }

  test.each(["lost", "unavailable"] as const)(
    "a POST that the server stored but answered with a %s response is not posted again",
    async (outcome) => {
      const { stored, intake, posts } = issue([outcome]);

      expect(await intake.comment("acme/api#7", "run-1:comment:triage:2", "The plan")).toBe("https://c/1");
      expect(stored.map(({ body }) => body)).toEqual(["The plan\n\n<!-- factory:run-1:comment:triage:2 -->"]);
      expect(posts()).toBe(1);
    },
  );

  test("a POST that never reached the server is posted again", async () => {
    const { stored, intake, posts } = issue(["dropped"]);

    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/1");
    expect(stored).toHaveLength(1);
    expect(posts()).toBe(2);
  });

  test("a body over GitHub's limit is posted cut, with a note and the footer", async () => {
    const { stored, intake } = issue([]);

    await intake.comment("acme/api#7", "k1", `${"x".repeat(70_000)}`);

    expect(stored).toHaveLength(1);
    expect(stored[0]!.body.length).toBeLessThanOrEqual(65_536);
    expect(stored[0]!.body).toContain("cut");
    expect(markerKey(stored[0]!.body)).toBe("k1");
  });

  test("a cut never splits a character in two", async () => {
    const { stored, intake } = issue([]);

    await intake.comment("acme/api#7", "k1", "😀".repeat(40_000));

    expect(stored[0]!.body.length).toBeLessThanOrEqual(65_536);
    expect(stored[0]!.body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  test.each([
    [400, "Bad Request", true],
    [404, "Not Found", true],
    [410, "Gone", true],
    [413, "Payload Too Large", true],
    [422, "Validation Failed", true],
    [401, "Bad credentials", false],
    [403, "Resource not accessible by integration", false],
    [403, "You have exceeded a secondary rate limit", false],
    [422, "You have exceeded a secondary rate limit. Please wait", false],
    [422, "Abuse detection mechanism triggered", false],
    [
      422,
      JSON.stringify({
        message: "Validation Failed",
        errors: [{ field: "body", message: "mentions an abuse report" }],
      }),
      true,
    ],
    [400, "Invalid throttle setting", true],
    [429, "slow down", false],
    [408, "timeout", false],
    [500, "oops", false],
  ])("a %i answer (%s) is a refusal for good: %s", async (status, text, forGood) => {
    const gh = new GitHub(async () => "tok", {
      fetch: (async (_url: URL, init: RequestInit) =>
        init.method === "GET"
          ? new Response("[]", { status: 200 })
          : new Response(text, { status })) as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    const failure = await new GitHubIntake(gh, "acme/api", [])
      .comment("acme/api#7", "k1", "text")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(forGood ? CommentRejectedError : GitHubError);
    expect(failure).toHaveProperty("message", expect.stringContaining(String(status)));
  });

  test("a 401 is tried again on the next call and then posts once", async () => {
    const { stored, intake, posts } = issue(["unauthorized"]);

    const first = await intake.comment("acme/api#7", "k1", "text").catch((error: unknown) => error);
    expect(first).toBeInstanceOf(GitHubError);
    expect(first).not.toBeInstanceOf(CommentRejectedError);
    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/1");

    expect(stored).toHaveLength(1);
    expect(posts()).toBe(2);
  });

  test("a throttling 422 is tried again on the next call and then posts once", async () => {
    const { stored, intake, posts } = issue(["throttled"]);

    const first = await intake.comment("acme/api#7", "k1", "text").catch((error: unknown) => error);
    expect(first).toBeInstanceOf(GitHubError);
    expect(first).not.toBeInstanceOf(CommentRejectedError);
    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/1");

    expect(stored).toHaveLength(1);
    expect(posts()).toBe(2);
  });

  test("a lost response is found even when many older comments were edited just now", async () => {
    const edited = Array.from({ length: 1000 }, (_, i) => comment(i + 1, `edited ${i}`, "User", NOW.toISOString()));
    const { stored, intake, posts } = issue(["lost"], { seed: edited });

    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/1001");

    expect(stored).toHaveLength(1001);
    expect(posts()).toBe(1);
  });

  test.each(["lost", "unavailable"] as const)(
    "the last attempt's %s response is looked for before the call fails",
    async (outcome) => {
      const older = Array.from({ length: 1000 }, (_, i) => comment(i + 1, `older ${i}`, "User"));
      const { stored, intake, posts } = issue(["dropped", "dropped", "dropped", outcome], { seed: older });

      expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/1001");

      expect(stored).toHaveLength(1001);
      expect(posts()).toBe(4);
    },
  );

  test("a lost response is found even when the issue holds more comments than one listing reads", async () => {
    const older = Array.from({ length: 1000 }, (_, i) => comment(i + 1, marker(`older-${i}`)));
    const { stored, intake, posts } = issue(["lost"], { seed: older });

    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/1001");

    expect(stored).toHaveLength(1001);
    expect(posts()).toBe(1);
  });

  test("a human comment quoting the key inline does not stand for the factory's comment", async () => {
    const { stored, intake, posts } = issue([], {
      seed: [comment(1, `The footer looks like \`${marker("k1")}\` in the source.`, "User")],
    });

    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/2");

    expect(posts()).toBe(1);
    expect(stored).toHaveLength(2);
  });

  test("a human comment ending with a matching footer does not stand for the factory's comment", async () => {
    const { stored, intake, posts } = issue([], { seed: [comment(1, `copied\n\n${marker("k1")}\n`, "User")] });

    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/2");

    expect(posts()).toBe(1);
    expect(stored).toHaveLength(2);
  });

  test("a bot's comment ending with the footer, with trailing whitespace, is the factory's", async () => {
    const { intake, posts } = issue([], { seed: [comment(1, `text\n\n${marker("k1")}\n\n`)] });

    expect(await intake.comment("acme/api#7", "k1", "text")).toBe("https://c/1");

    expect(posts()).toBe(0);
  });

  test("a lookup that fails before the POST is an ordinary error, not a refusal", async () => {
    const { intake, posts } = issue([], { failGets: { 1: 404 } });

    const failure = await intake.comment("acme/api#7", "k1", "text").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GitHubError);
    expect(failure).not.toBeInstanceOf(CommentRejectedError);
    expect(posts()).toBe(0);
  });

  test("a lookup that fails after an ambiguous POST is an ordinary error, not a refusal", async () => {
    const { intake, posts } = issue(["dropped"], { failGets: { 2: 404 } });

    const failure = await intake.comment("acme/api#7", "k1", "text").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GitHubError);
    expect(failure).not.toBeInstanceOf(CommentRejectedError);
    expect(posts()).toBe(1);
  });

  test("a marker quoted in the output neither hides the footer nor stands for another comment's key", async () => {
    const { stored, intake } = issue([]);
    const quoted = "Example: <!-- factory:doc-example -->";

    await intake.comment("acme/api#7", "k1", quoted);
    await intake.comment("acme/api#7", "k1", quoted);
    await intake.comment("acme/api#7", "doc-example", "a real comment");

    expect(stored.map(({ body }) => markerKey(body))).toEqual(["k1", "doc-example"]);
  });
});

describe("an incident filed through the GitHub client opens one issue", () => {
  type Stored = {
    number: number;
    title: string;
    body: string;
    labels?: Array<{ name: string }>;
    html_url: string;
    user: { type: string };
    updated_at: string;
  };
  const SINCE = new Date("2026-06-01T12:00:00Z");
  const incident = (over: Partial<IncidentIssue> = {}): IncidentIssue => ({
    repository: "acme/factory",
    key: "run-1:incident:3",
    title: "t",
    body: "Body",
    labels: [],
    ...over,
  });

  /** The repository's issues behind GitHub's REST paths: `state=all` and `since` on the update time. `lose` drops the first POST's answer after storing it. */
  function repository(opts: { seed?: Array<Stored>; lose?: boolean } = {}) {
    const stored: Array<Stored> = [...(opts.seed ?? [])];
    const requests: Array<string> = [];
    let lose = opts.lose ?? false;
    const fetchFake = (async (url: URL, init: RequestInit) => {
      requests.push(`${init.method} ${url.pathname}`);
      if (init.method === "GET") {
        const since = url.searchParams.get("since");
        const page = Number(url.searchParams.get("page") ?? 1);
        const visible = stored.filter((i) => since === null || Date.parse(i.updated_at) >= Date.parse(since));
        return new Response(JSON.stringify(page === 1 ? visible : []), { status: 200 });
      }
      const { title, body, labels } = JSON.parse(String(init.body)) as {
        title: string;
        body: string;
        labels: Array<string>;
      };
      const number = stored.length + 1;
      const issue = {
        number,
        title,
        body,
        labels: labels.map((name) => ({ name })),
        html_url: `https://github.example.test/acme/factory/issues/${number}`,
        user: { type: "Bot" },
        updated_at: SINCE.toISOString(),
      };
      stored.push(issue);
      if (lose) {
        lose = false;
        throw Object.assign(new TypeError("fetch failed"), { name: "TypeError" });
      }
      return new Response(JSON.stringify(issue), { status: 201 });
    }) as unknown as typeof fetch;
    const gh = new GitHub(async () => "tok", { fetch: fetchFake, sleep: async () => undefined });
    return { stored, requests, incidents: new GitHubIncidents(gh) };
  }

  test("opens an issue in the incidents repository with the key as its footer", async () => {
    const { stored, incidents } = repository();

    const { url } = await incidents.file(incident({ title: "triage step failed" }), SINCE);

    expect(url).toBe("https://github.example.test/acme/factory/issues/1");
    expect(stored.map(({ title, body }) => [title, body])).toEqual([
      ["triage step failed", "Body\n\n<!-- factory:run-1:incident:3 -->"],
    ]);
  });

  test("opens the issue with the incident's labels", async () => {
    const { stored, incidents } = repository();

    await incidents.file(incident({ labels: ["factory:Factory@staging"] }), SINCE);

    expect(stored.map(({ labels }) => labels)).toEqual([[{ name: "factory:Factory@staging" }]]);
  });

  test("a second delivery of the incident finds the issue and opens none", async () => {
    const { stored, incidents } = repository();

    const first = await incidents.file(incident(), SINCE);
    const second = await incidents.file(incident(), SINCE);

    expect(second).toEqual(first);
    expect(stored).toHaveLength(1);
  });

  test("a POST whose answer was lost after GitHub stored it opens no second issue", async () => {
    const { stored, requests, incidents } = repository({ lose: true });

    const { url } = await incidents.file(incident(), SINCE);

    expect(url).toBe("https://github.example.test/acme/factory/issues/1");
    expect(stored).toHaveLength(1);
    expect(requests.filter((r) => r.startsWith("POST"))).toEqual(["POST /repos/acme/factory/issues"]);
  });

  test("a person's issue that quotes the marker is not the factory's", async () => {
    const quoted = {
      number: 1,
      title: "Copied",
      body: "<!-- factory:run-1:incident:3 -->",
      html_url: "https://github.example.test/acme/factory/issues/1",
      user: { type: "User" },
      updated_at: SINCE.toISOString(),
    };
    const { stored, incidents } = repository({ seed: [quoted] });

    const { url } = await incidents.file(incident(), SINCE);

    expect(url).toBe("https://github.example.test/acme/factory/issues/2");
    expect(stored).toHaveLength(2);
  });
});

describe("how an incident's issue ends, and whether the running core holds its fix", () => {
  /** GitHub answering the GraphQL issue query with `issue` and the compare API with `compare` (status by path). */
  function github(issue: unknown, compare: Record<string, number | string> = {}) {
    const asked: Array<unknown> = [];
    const fetchFake = (async (url: URL, init: RequestInit) => {
      if (url.pathname === "/graphql") {
        asked.push(JSON.parse(String(init.body)).variables);
        return new Response(JSON.stringify({ data: { repository: { issue } } }), { status: 200 });
      }
      const answer = compare[url.pathname];
      if (typeof answer === "string") return new Response(JSON.stringify({ status: answer }), { status: 200 });
      return new Response(JSON.stringify({ message: "Not Found" }), { status: answer ?? 404 });
    }) as unknown as typeof fetch;
    const gh = new GitHub(async () => "tok", { fetch: fetchFake, sleep: async () => undefined });
    return { asked, incidents: new GitHubIncidents(gh) };
  }
  const closedBy = (stateReason: string, closer: unknown) => ({
    state: "CLOSED",
    stateReason,
    timelineItems: { nodes: [{ closer }] },
  });

  test.each([
    ["an open issue", { state: "OPEN", stateReason: null, timelineItems: { nodes: [] } }, { state: "open" }],
    [
      "an issue a merged pull request closed: its merge commit",
      closedBy("COMPLETED", { __typename: "PullRequest", mergeCommit: { oid: "m1" } }),
      { state: "fixed", commit: "m1" },
    ],
    [
      "an issue a commit closed: that commit",
      closedBy("COMPLETED", { __typename: "Commit", oid: "c1" }),
      { state: "fixed", commit: "c1" },
    ],
    ["an issue a person closed as completed", closedBy("COMPLETED", null), { state: "closed" }],
    [
      "an issue closed as not planned",
      closedBy("NOT_PLANNED", { __typename: "PullRequest", mergeCommit: { oid: "m1" } }),
      { state: "closed" },
    ],
  ])("%s", async (_case, issue, resolution) => {
    const { asked, incidents } = github(issue);

    const read = await incidents.resolution("acme/factory", 7);

    expect(read).toEqual(resolution);
    expect(asked).toEqual([{ owner: "acme", name: "factory", number: 7 }]);
  });

  test("the core holds the fix when its revision is the fix commit or ahead of it, and not when behind or unknown", async () => {
    const { incidents } = github(null, {
      "/repos/acme/factory/compare/fix...ahead": "ahead",
      "/repos/acme/factory/compare/fix...fix": "identical",
      "/repos/acme/factory/compare/fix...behind": "behind",
      "/repos/acme/factory/compare/fix...diverged": "diverged",
    });

    const held = await Promise.all(
      ["ahead", "fix", "behind", "diverged", "unknown"].map((revision) =>
        incidents.contains("acme/factory", "fix", revision),
      ),
    );

    expect(held).toEqual([true, true, false, false, false]);
  });
});

describe("gaps: marker and ref helpers", () => {
  test("marker_key finds a marker in the middle of a body and ignores a malformed one", () => {
    expect(markerKey(`a ${marker("run-1:comment_2.x")} b`)).toBe("run-1:comment_2.x");
    expect(markerKey("<!-- factory: -->")).toBeNull();
    expect(markerKey("<!-- factory:a b -->")).toBeNull();
    expect(markerKey("")).toBeNull();
    expect(markerKey(null)).toBeNull();
  });

  test("marker format is fixed", () => {
    expect(marker("gate-notice:run-1")).toBe("<!-- factory:gate-notice:run-1 -->");
  });

  test("split ref uses the last #", () => {
    expect(splitRef("o/r#3#4")).toEqual(["o/r#3", 4]);
    expect(() => splitRef("o/r#")).toThrow();
    expect(() => splitRef("o/r#x")).toThrow();
  });

  test("an assignment with no assignee or label name is ignored", () => {
    expect(
      assignedWithLabel(
        [{ event: "labeled" }, { event: "assigned" }, { event: "assigned", assignee: null }],
        ASSIGNEES,
        LABELS,
      ),
    ).toBe(false);
  });
});

describe("gaps: GitHub client", () => {
  type Call = { url: URL; init: RequestInit };

  function client(responses: Array<Response | Error>, opts: { sleeps?: Array<number> } = {}) {
    const calls: Array<Call> = [];
    const sleeps = opts.sleeps ?? [];
    const fetchFake = (async (url: URL, init: RequestInit) => {
      calls.push({ url, init });
      const r = responses.shift();
      if (r === undefined) throw new Error("no more responses");
      if (r instanceof Error) throw r;
      return r;
    }) as unknown as typeof fetch;
    const gh = new GitHub(async () => "tok-SECRET-123", {
      fetch: fetchFake,
      sleep: async (ms) => void sleeps.push(ms),
    });
    return { gh, calls, sleeps };
  }
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  test("text returns a log's plain-text body as it is, not parsed as JSON", async () => {
    const log = "2026-11-25T22:09:11.4576531Z     Received: null\n";
    const { gh, calls } = client([new Response(log, { status: 200 })]);
    expect(await gh.text("/repos/o/r/actions/jobs/70/logs")).toBe(log);
    expect(calls[0]!.url.toString()).toBe("https://api.github.com/repos/o/r/actions/jobs/70/logs");
    expect(calls[0]!.init.method).toBe("GET");
  });

  test("text throws a GitHubError with the status when GitHub refuses the log", async () => {
    const { gh } = client([new Response('{"message":"Must have admin rights to Repository."}', { status: 403 })]);
    await expect(gh.text("/repos/o/r/actions/jobs/70/logs")).rejects.toMatchObject({ status: 403 });
  });

  test("a request carries the headers, the base URL and the query", async () => {
    const { gh, calls } = client([ok({ a: 1 })]);
    expect(await gh.json("GET", "/repos/o/r/issues", { params: { state: "open", page: 2 } })).toEqual({ a: 1 });
    const { url, init } = calls[0]!;
    expect(url.toString()).toBe("https://api.github.com/repos/o/r/issues?state=open&page=2");
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({
      Authorization: "Bearer tok-SECRET-123",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "factory-orchestrator",
    });
    expect(init.body).toBeUndefined();
  });

  test("a JSON body is sent with a content type", async () => {
    const { gh, calls } = client([ok({ html_url: "u" }, 201)]);
    await gh.json("POST", "/x", { json: { body: "hi" } });
    expect(calls[0]!.init.body).toBe('{"body":"hi"}');
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  test("an empty body gives null", async () => {
    const { gh } = client([new Response(null, { status: 200 })]);
    expect(await gh.json("PATCH", "/x")).toBeNull();
  });

  test("an unexpected status raises with the status and the first 300 characters of the body", async () => {
    const { gh } = client([new Response("n".repeat(400), { status: 404 })]);
    const err = (await gh.json("GET", "/x").catch((error: unknown) => error)) as Error;
    expect(err).toBeInstanceOf(GitHubError);
    expect(err.message).toBe(`GET /x: HTTP 404: ${"n".repeat(300)}`);
  });

  test("ok statuses can be widened", async () => {
    const { gh } = client([new Response(JSON.stringify({}), { status: 202 })]);
    expect(await gh.json("DELETE", "/x", { ok: [202] })).toEqual({});
  });

  test("503 is retried with 5, 10, 20 second waits and the last response is returned", async () => {
    const { gh, calls, sleeps } = client([1, 2, 3, 4].map(() => new Response("down", { status: 503 })));
    const r = await gh.request("GET", "/x");
    expect(r.status).toBe(503);
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([5000, 10_000, 20_000, 40_000]);
  });

  test("a rate-limit 403 is retried but another 403 is not", async () => {
    const a = client([new Response("API Rate Limit exceeded", { status: 403 }), ok({ ok: true })]);
    expect(await a.gh.json("GET", "/x")).toEqual({ ok: true });
    expect(a.sleeps).toEqual([5000]);
    const b = client([new Response("forbidden", { status: 403 })]);
    await expect(b.gh.json("GET", "/x")).rejects.toThrow("HTTP 403");
    expect(b.sleeps).toEqual([]);
  });

  test("a transport error is retried with 1, 2, 4 second waits, then raised without the message or the token", async () => {
    const boom = () => Object.assign(new TypeError("fetch failed: tok-SECRET-123"), { name: "TypeError" });
    const { gh, calls, sleeps } = client([boom(), boom(), boom(), boom()]);
    const err = (await gh.json("GET", "/x").catch((error: unknown) => error)) as Error;
    expect(err).toBeInstanceOf(GitHubError);
    expect(err.message).toBe("GET /x: TypeError");
    expect(err.message).not.toContain("SECRET");
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  test("a transport error followed by success succeeds", async () => {
    const { gh } = client([new TypeError("x"), ok([1])]);
    expect(await gh.json("GET", "/x")).toEqual([1]);
  });

  test("paged follows pages of 100 until a short page", async () => {
    const page = (n: number) => ok(Array.from({ length: n }, (_, i) => i));
    const { gh, calls } = client([page(100), page(100), page(7)]);
    expect(await gh.paged("/x", { state: "open" })).toHaveLength(207);
    expect(calls.map((c) => c.url.search)).toEqual([
      "?state=open&per_page=100&page=1",
      "?state=open&per_page=100&page=2",
      "?state=open&per_page=100&page=3",
    ]);
  });

  test("paged stops once it holds the limit, even on a full page", async () => {
    const full = () => ok(Array.from({ length: 100 }, (_, i) => i));
    const { gh, calls } = client([full(), full(), full()]);
    expect(await gh.paged("/x", undefined, 150)).toHaveLength(200);
    expect(calls).toHaveLength(2);
  });
});

describe("gaps: notifier", () => {
  function webhook(status: number) {
    const received: Array<any> = [];
    const server = createServer((req, res) => {
      void readBody(req).then((body) => {
        received.push({ method: req.method, type: req.headers["content-type"], body: JSON.parse(body) });
        res.writeHead(status).end();
      });
    });
    return new Promise<{ url: string; received: Array<any>; close: () => void }>((resolve) => {
      server.listen(0, "127.0.0.1", () =>
        resolve({
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
          received,
          close: () => server.close(),
        }),
      );
    });
  }

  test("the payload has text, one mrkdwn block and metadata", async () => {
    const w = await webhook(200);
    try {
      await new SlackNotifier(w.url).notify("AWAIT_GATE", "run-1", "o/r#1", "https://x/1", "msg");
    } finally {
      w.close();
    }
    const text = "*AWAIT_GATE* factory run `run-1` for <https://x/1|o/r#1>: msg";
    expect(w.received).toEqual([
      {
        method: "POST",
        type: "application/json",
        body: {
          text,
          blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
          metadata: { event_type: "factory_await_gate", event_payload: { run_id: "run-1", ref: "o/r#1" } },
        },
      },
    ]);
  });

  test("block text over Slack's 3,000 character limit is cut, not left to fail with HTTP 400", async () => {
    const w = await webhook(200);
    try {
      await new SlackNotifier(w.url).notify("ESCALATED", "run-1", "o/r#1", "https://x/1", "y".repeat(5000));
    } finally {
      w.close();
    }
    const { body } = (w.received as Array<{ body: { text: string; blocks: Array<{ text: { text: string } }> } }>)[0]!;
    expect(Array.from(body.blocks[0]!.text.text)).toHaveLength(3000);
    expect(body.blocks[0]!.text.text.endsWith("y…")).toBe(true);
    expect(body.text).toBe(body.blocks[0]!.text.text);
  });

  test.each([
    ["an entity", "&amp;", "&am"],
    ["a link", "<https://x/1|Run Thread>", "<https://x/1|Run"],
  ])("a cut through %s drops the unfinished piece", (_name, whole, partial) => {
    const head = "a".repeat(10);

    expect(cutSlackText(`${head}${whole}`, head.length + partial.length + 1)).toBe(`${head}…`);
    expect(cutSlackText(`${head}${whole}`, head.length + whole.length)).toBe(`${head}${whole}`);
  });

  test("a failing webhook raises with the status", async () => {
    const w = await webhook(500);
    try {
      await expect(new SlackNotifier(w.url).notify("E", "r", "o/r#1", "u", "m")).rejects.toThrow(
        "Slack webhook returned HTTP 500",
      );
    } finally {
      w.close();
    }
  });

  test("a redirect counts as a failure and is not followed", async () => {
    const w = await webhook(302);
    try {
      await expect(new SlackNotifier(w.url).notify("E", "r", "o/r#1", "u", "m")).rejects.toThrow("HTTP 302");
    } finally {
      w.close();
    }
  });

  test("a connection failure raises without the webhook URL", async () => {
    const url = "http://127.0.0.1:1/services/T0/B0/SECRETPART";
    const err = (await new SlackNotifier(url)
      .notify("E", "r", "o/r#1", "u", "m")
      .catch((error: unknown) => error)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/^Slack webhook request failed: /);
    expect(err.message).not.toContain("SECRETPART");
  });

  test("the null notifier does nothing", async () => {
    await expect(new NullNotifier().notify()).resolves.toBeUndefined();
  });
});
