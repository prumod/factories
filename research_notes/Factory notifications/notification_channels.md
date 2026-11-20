# Notification channels for ESCALATED and NEEDS_INFO

Research date: 2026-11-19. T3 Code facts come from its repository at commit [`2ab3b7f`](https://github.com/pingdotgg/t3code/tree/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628) (main, 2026-11-19). Repo activity and licences come from the GitHub REST API on that date. Each fact links to its source. Tags:

- **(unverified)**: no primary source read this session. Treat as a guess.
- **(search)**: from a search-result summary; the page itself was not read. (No claim in this file needed this tag.)

T3 Code links below use `T3@2ab3b7f` as shorthand for `https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628`.

Current factory code this note refers to:

- `Notifier` interface and `SlackNotifier`: [apps/backend/src/adapters/notify.ts:3](../../apps/backend/src/adapters/notify.ts)
- Escalation posts the issue comment, then calls `notify`: [apps/backend/src/engine.ts:419](../../apps/backend/src/engine.ts)
- A failed notice is logged and does not block the run: [apps/backend/src/engine.ts:450](../../apps/backend/src/engine.ts)
- The webhook URL comes from `FACTORY_SLACK_WEBHOOK_URL`: [apps/backend/src/cli.ts:161](../../apps/backend/src/cli.ts) and [apps/backend/src/dashboard.ts:150](../../apps/backend/src/dashboard.ts)
- The trigger assigns issues to `TiagoJacinto`: [config/automations/issue-assigned/automation.md:7](../../config/automations/issue-assigned/automation.md)
- The `escalated` and `needs-info` comments do not @mention anyone: [config/messages/escalated.tsx](../../config/messages/escalated.tsx), [config/messages/needs-info.tsx](../../config/messages/needs-info.tsx)

## 1. Can an external service post into, or start, a T3 Code thread?

### Takeaway

Yes. T3 Code documents three ways, and all three are stable user features:

1. A **webhook automation**: an HTTP POST to a task URL starts an agent run.
2. A **remote MCP server** at `/mcp`: an outside agent signs in with OAuth and can start and message threads.
3. The **`t3 thread` CLI** on the host: it can start a thread or send a message to one.

None of the three is a notification channel. Every message starts an **agent turn**, which uses the provider subscription and gives untrusted text to an agent. There is no documented way to drop a plain message into a thread without starting a turn.

T3 Code (pingdotgg/t3code) is a different product from **T3 Chat**. T3 Code is an MIT-licensed control plane that drives coding agents on your own machine. T3 Chat is a separate account and product. Linking a paid T3 Chat account only raises the T3 Connect machine limit.

### Cited Findings

**What T3 Code is**

- T3 Code is "The open-source control plane for coding agents". It runs Claude Code, Codex and other agents on your machine. — [README](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/README.md)
- T3 Chat is a separate account. Linking a T3 Chat Pro account raises the T3 Connect limit to 10 machines. The free T3 Chat plan keeps the limit of 3. T3 Code itself is free and MIT. — [FAQ](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/faq.md#how-much-does-t3-code-cost)

**Webhook automations (documented)**

- In **Settings → Scheduled tasks**, a task with the schedule **On webhook** runs whenever another service calls its URL. A public URL needs a T3 Connect managed tunnel. Without one, the editor shows only the URL's path. — [Webhook automations](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/project-settings.md#webhook-automations)
- The prompt is a template. `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}` and `{{request}}` insert request values. Each value reaches the agent wrapped in `<webhook-data-…>` tags and is marked as untrusted. The docs say this "doesn't guarantee the agent ignores what the text says". — same page
- Without a signature, "anyone with the URL can start a run with any content". You can require an HMAC signature (GitHub style `x-hub-signature-256`). You can also add filters, a duplicate key (7 days) and a coalesce window (10–3600 s). — same page
- If the environment is offline, the sender gets an error. **Hold webhooks while offline** makes T3 Connect store requests for up to 24 hours. — same page
- **Destination** chooses where runs go: a new thread each run, or one thread that later runs post into. The one-thread mode either continues the conversation or starts each run in a fresh session. — [Scheduled tasks on mobile](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/project-settings.md#scheduled-tasks-on-mobile)
- In the source, the route is `/api/hooks/:hookId/:token`. The token in the path and an optional body signature authenticate the request. — [packages/contracts/src/environmentHttp.ts:1055-1067](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/packages/contracts/src/environmentHttp.ts#L1055-L1067). The body limit is 1 MiB. — [apps/server/src/scheduledTasks/webhookRoute.ts](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/apps/server/src/scheduledTasks/webhookRoute.ts). The exact path is source only; the docs say to copy the URL from the editor.

**MCP server for outside agents (documented)**

- Agents that T3 Code did not start can "read projects and threads, start and message threads". The URL is the environment address plus `/mcp`. — [Outside agents](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/outside-agents.md#get-the-mcp-url)
- Sign-in uses OAuth. "Agents without OAuth support cannot connect." Credentials go only over `https` or to `localhost`, so a plain-`http` LAN address cannot finish signing in. A sign-in lasts 30 days, then the agent must be approved again. — [Outside agents](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/outside-agents.md#other-agents-and-bots), [Remove an agent](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/outside-agents.md#remove-an-agent)
- An outside agent should start work with `t3_thread_launch` and follow it with `t3_thread_wait` or `t3_thread_read`. Starting, messaging or stopping threads needs **Supervised** access or higher. — [What outside agents can call](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/outside-agents.md#what-outside-agents-can-call), [Approve a sign-in](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/outside-agents.md#approve-a-sign-in)

**`t3 thread` CLI (documented)**

- On the host, `t3 thread start . "<msg>"`, `t3 thread send <id> "<msg>" [--wait]`, `t3 thread show` and `t3 thread list` "use the same tools without a sign-in". `send` never interrupts: "a busy thread gets the message as its next turn". — [Scripts on the host](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/outside-agents.md#scripts-on-the-host)
- How it works in the source: the CLI reads the running server's local runtime state and issues itself a short-lived MCP session with `full-access` and `deviceType: "bot"`. It calls `/mcp` and revokes the session at exit. — [apps/server/src/cli/thread.ts:214-249](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/apps/server/src/cli/thread.ts#L214-L249). So the CLI needs the server's state directory on the same machine.

**Links (documented)**

- A prompt link such as `https://app.t3.codes/new?prompt=…&repo=owner/name` opens T3 Code with a **draft**. "A link never runs anything." A thread link with `?prompt=` puts the prompt in that thread's composer. — [Prompt links](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/prompt-links.md)
- The desktop app registers the `t3code://` scheme. The docs show it for pairing and OAuth return, not as a public message API. — [docs/user/remote-access.md:120](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/remote-access.md?plain=1#L120), [docs/operations/connect-setup.md:69-73](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/operations/connect-setup.md?plain=1#L69-L73)

**Push notifications (documented)**

- The phone app alerts you "when an agent finishes, fails, needs approval, or asks for input". It needs T3 Connect sign-in, linked environments and **Device Notifications**. "Background delivery requires T3 Connect; a direct or Tailscale connection alone does not enable push notifications." — [Mobile notifications](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/docs/user/mobile-notifications.md)

**Internal or undocumented**

- The server also has an `EnvironmentHttpApi` used by the CLI with short-lived bearer sessions. — [apps/server/src/cli/runningServer.ts:41-62](https://github.com/pingdotgg/t3code/blob/2ab3b7f59cd8cc4be8db884bc7ffc83681d3c628/apps/server/src/cli/runningServer.ts#L41-L62). It has no user docs, and its routes are not a stable contract.
- The web clients talk to the server over a WebSocket RPC (`apps/server/src/ws.ts`). Docs exist only under `docs/internals/`. Treat it as internal.
- I found no route or tool that appends a message to a thread **without** starting an agent turn.

### Inferences

- A T3 Code route would work like this. The factory POSTs to a webhook task. T3 Code runs an agent with the escalation text. When that run finishes, the T3 phone app sends a push. The push is a side effect of an agent run, so each notice costs one agent turn.
- The webhook is the least bad T3 route for a container. Use a signed request and filters. Set the destination to one thread, with a fresh session per run. This keeps a single "factory escalations" thread.
- From Docker, the webhook needs either the T3 Connect public URL (outbound HTTPS, works anywhere) or a host address the container can reach. A LAN address needs T3 Code listening on an interface the container can reach, for example through `host-gateway` **(unverified)**. The MCP route is poor for a daemon: OAuth with re-approval every 30 days. The CLI route needs the T3 state directory and binary inside the container.
- Use T3 Code later if you want an agent to *act* on escalations, for example to investigate a failed run. Do not use it to *notify*.

### Gaps

- The phone alert text for a webhook-started run was not tested.
- Whether T3 Connect's free tier limits webhook volume was not checked.

## 2. Channel comparison for one developer

### Takeaway

For one person, two channels stand out:

- **GitHub @mention**: zero new secrets, and push comes through GitHub Mobile. The factory already posts the comment; only the template must change.
- **ntfy**: the simplest push API. The hosted service has no account, and one `fetch` sends a message.

Telegram and Discord work but need an app account you may not use. Pushover is the most "pager-like" (emergency priority with retries) and costs $4.99 once per platform.

### Summary table

| Channel | Secret | Cost (solo) | Limits | Push to phone | `Notifier` effort |
|---|---|---|---|---|---|
| GitHub @mention | none new (GitHub App already posts) | free | n/a | GitHub Mobile, direct mentions | template change only |
| ntfy.sh hosted | topic name (acts as password), or a `tk_…` token with an account | free; paid tiers $5–20/month | 250 messages/day anonymous; 4,096 bytes/message | ntfy Android/iOS app | ~25 lines |
| ntfy self-hosted | `tk_…` access token | server you run | you set them | same apps; iOS needs `upstream-base-url` | ~25 lines + a container |
| Telegram bot | bot token + chat id | free | ~1 msg/s per chat; 4,096 chars | Telegram app | ~25 lines |
| Discord webhook | webhook URL (id + token) | free | 2,000 chars; per-route rate limits | Discord app | ~25 lines, or reuse Slack payload via `/slack` |
| Pushover | app token + user key | $4.99 once per platform | 10,000 msgs/month; 1,024 chars | Pushover app, emergency retries | ~30 lines |

### 2a. GitHub @mention notifications

**Cited Findings**

- You are subscribed to a conversation when you are assigned, opened it, commented, were @mentioned, or changed its state. — [About notifications: Default subscriptions](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications#notifications-and-subscriptions)
- Notifications go to the web inbox, GitHub Mobile and email. To use the inbox on web and Mobile, notifications must be on for both Email and On GitHub. — [Configuring notifications: Delivery options](https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications#notification-delivery-options)
- Email settings include "Your own updates, such as when you open, comment on, or close an issue or pull request". So by default GitHub does not email you about your own comments. — [Configuring notifications: Customizing your email notifications](https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications#customizing-your-email-notifications). That this is off by default is **(unverified)**.
- GitHub Mobile sends push for only these events: direct mentions, assignments, review requests and deployment approvals. You can set working hours for push. — [Managing your notification settings with GitHub Mobile](https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications#managing-your-notification-settings-with-github-mobile)
- Unsaved notifications are kept for 3 months. — [About notifications: Retention](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications#notification-retention-policy)

**Inferences for this factory**

- The factory's comments are authored by the GitHub App's bot, not by the maintainer. So they are not "your own updates", and the "own updates" setting does not suppress them.
- The maintainer is the assignee, so they are already subscribed. Today each `escalated` and `needs-info` comment should reach the web inbox and email. It does **not** cause a Mobile push, because a plain comment is not a direct mention.
- Adding `@<assignee>` to the `escalated` and `needs-info` templates should trigger the "direct mentions" push. That a mention written by a GitHub App bot counts as a direct mention is **(unverified)**; test it once.
- Setup: install GitHub Mobile and turn on **Direct mentions** push. Turn on email for participating. No secret, no code in the core.
- Reliability: it depends on GitHub, which the factory already needs. It fails together with the comment, so it gives no separate signal when GitHub itself is down.
- Implementation: no `Notifier` class. The handler needs the assignee login in its payload. Hard-coding a login in `config/messages/` is allowed, because it is definition, not core. Whether `run.ticket` carries the assignee is **(unverified)**.

### 2b. ntfy (hosted ntfy.sh and self-hosted)

**Cited Findings**

- Publish with HTTP PUT/POST. Topics are created on the fly. "Because there is no sign-up, the topic is essentially a password." Topic names are `[-_A-Za-z0-9]`, up to 64 characters. — [Publishing](https://docs.ntfy.sh/publish/), [Picking a topic](https://docs.ntfy.sh/publish/#picking-a-topic)
- "Obviously all topics on ntfy.sh are public". With ntfy Pro you can reserve topic names. — [Public topics](https://docs.ntfy.sh/publish/#public-topics), [ntfy.sh pricing](https://ntfy.sh/#pricing)
- The ntfy.sh logs contain topic names and IP addresses. Messages are cached for 12 h by default. "If you don't trust me or your messages are sensitive, run your own server." — [FAQ: Will you know what topics exist](https://docs.ntfy.sh/faq/#will-you-know-what-topics-exist-can-you-spy-on-me)
- Brute force is rate limited: a burst of 60 requests, then 1 every 10 s. — [FAQ: brute force](https://docs.ntfy.sh/faq/#if-topic-names-are-public-could-i-not-just-brute-force-them)
- Limits: a message is up to 4,096 bytes. The default request bucket is 60 and refills one request per 5 s. "On ntfy.sh, the daily message limit is 250." — [Limitations](https://docs.ntfy.sh/publish/#limitations)
- Paid tiers: Supporter $5–6/month (2,500 messages/day, 3 reserved topics), Pro $10–12/month (20k/day, 10 reserved), Business $20–25/month. — [ntfy.sh pricing](https://ntfy.sh/#pricing)
- Auth: username/password (Basic) or access tokens sent as `Authorization: Bearer tk_…`. Create tokens with `ntfy token` or in the web app's **Account** section. — [Access tokens](https://docs.ntfy.sh/publish/#access-tokens), [Config: Access tokens](https://docs.ntfy.sh/config/#access-tokens)
- Self-hosting: a Docker Compose example uses `binwiederhier/ntfy` with `NTFY_AUTH_DEFAULT_ACCESS: deny-all`. — [Config](https://docs.ntfy.sh/config/)
- iOS on self-hosted: "impossible to implement instant push notifications without a central server". Set `upstream-base-url: "https://ntfy.sh"` to forward poll requests that carry only the message ID. Without it, delivery "can take hours". — [iOS instant notifications](https://docs.ntfy.sh/config/#ios-instant-notifications)
- Useful headers and JSON fields: `Title`, `Priority` (1–5), `Tags`, `Click` (URL opened on tap), `Markdown`. JSON publishing POSTs to the **root** URL with a `topic` field. — [Publish as JSON](https://docs.ntfy.sh/publish/#publish-as-json), [Click action](https://docs.ntfy.sh/publish/#click-action), [Message priority](https://docs.ntfy.sh/publish/#message-priority)

**Setup**: install the ntfy app and subscribe to a long random topic. Put the topic URL in `deploy/.env`. Optionally create an ntfy.sh account and token, and reserve the topic (paid).

**Secret**: the topic URL, plus a token if you use auth. Treat both as secrets, as the factory already does with the Slack URL.

**Docker / home server**: hosted needs only outbound HTTPS to `ntfy.sh`. Self-hosted adds a service to `deploy/docker-compose.yml`, but your phone must reach it (LAN, Tailscale or a public URL). Self-hosted on iOS still sends message IDs to ntfy.sh.

```ts
// NtfyNotifier: url = "https://ntfy.sh/<random-topic>", token optional
const r = await fetch(this.url, {
  method: "POST",
  headers: {
    Title: `${event}: ${ref}`,
    Click: url,
    Priority: event === "ESCALATED" ? "4" : "3",
    Tags: "factory",
    ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
  },
  body: `Run ${runId}: ${message}`,
  redirect: "manual",
  signal: AbortSignal.timeout(15_000),
});
if (!r.ok) throw new Error(`ntfy returned HTTP ${r.status}`);
```

HTTP headers carry only Latin-1 text. Keep the `Title` ASCII, or use the JSON form for non-ASCII titles **(unverified for ntfy specifically; RFC 9110 behaviour)**.

### 2c. Telegram Bot API `sendMessage`

**Cited Findings**

- Create a bot with `/newbot` in @BotFather, which returns an authentication token. — [Bot features: Creating a new bot](https://core.telegram.org/bots/features#creating-a-new-bot)
- Requests go to `https://api.telegram.org/bot<token>/METHOD_NAME` over HTTPS. JSON bodies are allowed. The response has `ok`, an optional `description`, and an `error_code`. — [Making requests](https://core.telegram.org/bots/api#making-requests)
- `sendMessage` takes `chat_id` and `text` (1–4096 characters after entity parsing), plus optional `parse_mode` and `link_preview_options`. — [sendMessage](https://core.telegram.org/bots/api#sendmessage)
- `getUpdates` returns incoming updates by long polling. — [getUpdates](https://core.telegram.org/bots/api#getupdates)
- Messaging is free. In one chat, "avoid sending more than one message per second", or you get 429 errors. — [Bots FAQ: limits](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this)

**Setup**: create a bot and send it `/start` from your account. Read your `chat_id` from `getUpdates`. A bot cannot message a user who has not started it first **(unverified)**.

**Secret**: the bot token, which sits in the URL path, so never log the URL. The chat id is not secret.

**Docker**: outbound HTTPS to `api.telegram.org` only.

```ts
const r = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ chat_id: this.chatId, text: `${event} ${ref} (run ${runId}): ${message}\n${url}` }),
  signal: AbortSignal.timeout(15_000),
});
const j = (await r.json()) as { ok: boolean; error_code?: number };
if (!j.ok) throw new Error(`Telegram returned ${j.error_code ?? r.status}`);
```

### 2d. Discord webhooks

**Cited Findings**

- "Webhooks are a low-effort way to post messages to channels in Discord. They do not require a bot user or authentication to use." — [Webhook resource](https://docs.discord.com/developers/resources/webhook)
- Execute Webhook is `POST /webhooks/{webhook.id}/{webhook.token}`. `content` holds up to 2000 characters; `embeds` up to 10. `?wait=true` waits for confirmation and returns the message. When `wait` is false, a message that is not saved returns no error. — [Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)
- A Slack-compatible endpoint exists: the same URL plus `/slack`. Discord does not support Slack's `channel`, `icon_emoji`, `mrkdwn` or `mrkdwn_in`. — [Execute Slack-Compatible Webhook](https://docs.discord.com/developers/resources/webhook#execute-slack-compatible-webhook)
- Rate limits apply per route and globally. Responses carry `X-RateLimit-*` headers, and 429 means you exceeded a limit. — [Rate limits](https://docs.discord.com/developers/topics/rate-limits)

**Setup**: create a private server, then a channel. In **Channel settings → Integrations → Webhooks**, create a webhook and copy its URL **(unverified UI path)**. Install the Discord app for push.

**Secret**: the webhook URL. It embeds the token.

**Docker**: outbound HTTPS to `discord.com` only.

**Note**: the current `SlackNotifier` could POST to `<discord-url>/slack` with no code change. But Slack's `<url|text>` link syntax and `blocks` would likely not render **(unverified)**, so a small native adapter is cleaner.

```ts
const r = await fetch(`${this.webhookUrl}?wait=true`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ content: `**${event}** [${ref}](${url}) run \`${runId}\`: ${message}`.slice(0, 2000), allowed_mentions: { parse: [] } }),
  redirect: "manual",
  signal: AbortSignal.timeout(15_000),
});
if (!r.ok) throw new Error(`Discord webhook returned HTTP ${r.status}`);
```

### 2e. Pushover

**Cited Findings**

- POST to `https://api.pushover.net/1/messages.json` with `token` (application API token), `user` (user key) and `message`. Optional fields include `title`, `url`, `url_title` and `priority`. — [Pushover API](https://pushover.net/api)
- Priority 2 (emergency) repeats the alert every `retry` seconds (minimum 30) until `expire`. — [Pushover API: Priority](https://pushover.net/api#priority)
- Messages are limited to 1024 UTF-8 characters and the title to 250. URLs are limited to 512 characters. Each account sends 10,000 messages per month free. — [Pushover API: Limitations](https://pushover.net/api#limits)
- A 4xx response or `status` ≠ 1 means "repeating your same request will not work". A 5xx means a temporary problem. — [Being friendly to our API](https://pushover.net/api#friendly)
- Individuals pay $4.99 USD once per platform (iOS, Android, Desktop), after a 30-day trial. There are no subscription fees for individuals. — [Pricing](https://pushover.net/pricing)

**Setup**: create an account and install the app. Copy the user key from the dashboard, and register an application to get its API token.

**Secrets**: the app token and the user key.

**Docker**: outbound HTTPS to `api.pushover.net` only.

```ts
const r = await fetch("https://api.pushover.net/1/messages.json", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    token: this.appToken, user: this.userKey,
    title: `${event}: ${ref}`.slice(0, 250),
    message: `Run ${runId}: ${message}`.slice(0, 1024),
    url, url_title: "Open issue",
    priority: event === "ESCALATED" ? 1 : 0,
  }),
  signal: AbortSignal.timeout(15_000),
});
const j = (await r.json()) as { status: number };
if (!r.ok || j.status !== 1) throw new Error(`Pushover returned HTTP ${r.status}`);
```

### Notes that apply to every channel

- All four push channels need only **outbound** HTTPS from the container. No inbound port opens on the home network. The T3 Code webhook is the exception: it needs either T3 Connect or a route from the container to the host.
- The engine does not retry a failed notice. It logs a warning and moves on, and records the effect only on success ([engine.ts:450-456](../../apps/backend/src/engine.ts)). A home internet outage at escalation time loses the push. The GitHub comment still records the escalation.
- Keep the existing rule: report only the error type, never the URL or token ([notify.ts:27-29](../../apps/backend/src/adapters/notify.ts)).

## 3. Recommendation

### Takeaway

1. **Do this first:** @mention the assignee in the `escalated` and `needs-info` comment templates, and turn on GitHub Mobile "Direct mentions" push. It needs no secret and no new service, and the change stays in `config/`.
2. **For a push that does not depend on GitHub:** replace `SlackNotifier` with an `NtfyNotifier` that posts to hosted ntfy.sh on a long random topic. If you want an emergency alarm with retries, or a paid service with no public-topic model, use Pushover instead.
3. **Do not add Apprise or shoutrrr.** Do not build a generic URL-template adapter yet. Remove the Slack adapter instead of keeping it next to the new one.
4. **Do not use T3 Code as a notification channel.** Its webhook automation is documented and stable, but every delivery starts an agent run.

### Cited Findings

- Apprise is a Python library and CLI (`pip install apprise`) with URL schemes such as `ntfy://topic`, `tgram://bottoken/ChatID`, `discord://webhook_id/webhook_token` and `pover://user@token`. — [Apprise README](https://github.com/caronc/apprise). BSD-2-Clause, active (last push 2026-11-19). — [GitHub API](https://api.github.com/repos/caronc/apprise)
- From a non-Python app, Apprise is reached through **Apprise API**, a separate container on port 8000. Its stateless `POST /notify/` takes `urls`, `body`, `title`, `type` and `format`. `APPRISE_STATELESS_URLS` can hold the URLs on the server. — [Apprise API README](https://github.com/caronc/apprise-api#stateless-solution)
- shoutrrr is a Go library and CLI "heavily inspired by caronc/apprise". The original repo's last push was 2026-07-01. — [containrrr/shoutrrr README](https://github.com/containrrr/shoutrrr), [GitHub API](https://api.github.com/repos/containrrr/shoutrrr). An active fork is published as `nickfedor/shoutrrr` (Docker) and `github.com/nicholas-fedor/shoutrrr` (Go). — [nicholas-fedor/shoutrrr README](https://github.com/nicholas-fedor/shoutrrr)

### Inferences

- **GitHub @mention first.** The maintainer already reads GitHub and is the assignee on every run. The comment is the record of the escalation. A mention turns it into a phone push for free.
- **ntfy over the others** for the second channel:
  - No account and no app-specific bot setup.
  - The secret is one URL, like today's Slack URL, so `cli.ts`, `dashboard.ts` and `deploy/.env` change only by name.
  - The `Click` header opens the issue on tap.
  - The 250 messages/day anonymous limit is far above one developer's escalation rate.
  - The weak point is privacy: topics on ntfy.sh are public by design. Escalation text is already redacted by the engine, but issue refs and run reasons still go to a third party.
- **Pushover instead** if you want emergency priority, which repeats until acknowledged, and a private key model. It costs $4.99 once per platform.
- **Generic adapter: not worth it now.**
  - Apprise needs a Python sidecar container, which adds another service to run and update for a 25-line problem.
  - shoutrrr is Go, and its original repo has gone quiet.
  - A "URL template" adapter must handle JSON escaping, headers and success checks that differ per service (Telegram `ok`, Pushover `status`, Discord `wait`). That is exactly the per-service code it hoped to avoid.
  - With one maintainer and one channel, a dedicated class is simpler and easier to test.
  - Revisit only if the factory gains users who each want a different channel. Then Apprise API with `APPRISE_STATELESS_URLS` is the lowest-code path, because the core would POST one JSON body to one URL.
- **Shape of the change:**
  - Make `notify.adapter` select `ntfy`. Read `FACTORY_NTFY_URL` and an optional `FACTORY_NTFY_TOKEN`.
  - Rename `notifierConfigured` to check the new variable in `dashboard.ts`.
  - Delete `SlackNotifier` and `FACTORY_SLACK_WEBHOOK_URL`, in line with the repo rule against compatibility layers.

### Gaps

- Not tested: whether a GitHub App bot's @mention produces a GitHub Mobile "direct mention" push.
- Not checked: whether the `escalated` and `needs-info` handler payloads expose the assignee login.
- No channel was tested end to end from the factory container.
