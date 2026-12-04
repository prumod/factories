# Spike C: the stop window (question 6) and OpenSandbox 1.3.0 versus 1.2.0 (question 7)

Research date: 2026-11-30. Read-only. Nothing was run except `docker inspect`, `docker info`, `docker image inspect` and `git`/`curl` reads. No container was stopped, restarted or executed into. The factory was not run. I changed no file in the repo except this note.

Context: [`../durability_options.md`](../durability_options.md), open questions 6 and 7, options (a) keep the sandbox and re-attach, (b) snapshot at interruption and continue the session.

**Tags used for the OpenSandbox source** (peeled commits, from `git ls-remote`):

| Tag | Commit |
|---|---|
| `release-1.2.0` (what the factory pins) | `62a64f0b48cdd6b410f36e53c74dc7559c87719a` |
| `release-1.2.1` | `db708c218771a8d311356f0e96552c15df6e097a` |
| `release-1.3.0` | `8408f65fbee36f6ffc04f04569ecb8cb3164983f` |

The running `factory-opensandbox-1` uses image `opensandbox/server:release-1.2.0`, id `sha256:25bebdcf…6f30`, created 2026-10-27T12:06:57Z (`docker inspect factory-opensandbox-1`; `docker image inspect opensandbox/server:release-1.2.0`). That matches the `release-1.2.0` release date (2026-10-27T12:50:49Z, GitHub API). I did not compare the image's build revision to the commit; treat "the image is built from `62a64f0`" as an inference.

Citation forms: `repo/file:line` is this repository. `OS@1.2.0 path:line` is OpenSandbox at that tag; the URL form is `https://github.com/opensandbox-group/OpenSandbox/blob/<tag>/<path>#L<line>`.

---

## Question 6. Is there time for a graceful shutdown?

**Answer.** No. Today there is no handler, so the process dies at once on SIGTERM and the 10 s window is unused. If a handler is added, the window is 10 s by default (nothing sets it), which is enough for a quick `pause` but not for a snapshot of a real repository checkout. The window can be raised with one line in the compose file.

### Evidence

**Grace period and stop signal (observed).**
- `docker inspect` of both running factory containers, read 2026-11-30:

  | Container | `Config.StopTimeout` | `Config.StopSignal` | `Config.Entrypoint` | `Config.Cmd` | `HostConfig.Init` | Restart policy |
  |---|---|---|---|---|---|---|
  | `factory-factory-1` (image `factory:local`) | `null` | `""` | `["/usr/bin/tini","--"]` | `["node","apps/backend/dist/src/cli.js","serve"]` | `null` | `unless-stopped` |
  | `factory-staging-factory-1` (image `factory:staging`) | `null` | `""` | same | same | `null` | `unless-stopped` |

- `StopTimeout=null` means no per-container value. The Docker CLI docs say: "If no default is configured for the container, the Daemon determines the default, and is 10 seconds for Linux containers" ([`docker container stop`, lines 56-61](https://github.com/docker/cli/blob/master/docs/reference/commandline/container_stop.md?plain=1#L56)). The compose spec says the same: "Default value is 10 seconds for the container to exit before sending SIGKILL" ([`stop_grace_period`, spec.md L2199-2210](https://github.com/compose-spec/compose-spec/blob/main/spec.md?plain=1#L2199)).
- `StopSignal=""` means the default. Compose: "If unset containers are stopped by Compose by sending `SIGTERM`" ([`stop_signal`, spec.md L2213-2216](https://github.com/compose-spec/compose-spec/blob/main/spec.md?plain=1#L2213)). `docker stop`: "The main process inside the container will receive `SIGTERM`, and after a grace period, `SIGKILL`" ([container_stop.md L22-24](https://github.com/docker/cli/blob/master/docs/reference/commandline/container_stop.md?plain=1#L22)).
- Neither `deploy/docker-compose.yml:74-128` (the `factory` service) nor `deploy/staging.env` sets `stop_grace_period`, `stop_signal` or `init`. The Dockerfile has no `STOPSIGNAL`. `factory-staging` is the same compose file with `COMPOSE_PROJECT_NAME=factory-staging` (`deploy/staging.env:6`), so it has the same values.

**PID 1 and signal forwarding.**
- `Dockerfile:24` installs `tini`. `Dockerfile:69-70`: `ENTRYPOINT ["/usr/bin/tini", "--"]`, `CMD ["node", "apps/backend/dist/src/cli.js", "serve"]`. So PID 1 is tini and the child is Node 22 (not Bun, no shell wrapper). The Docker `--init` flag is not used (`HostConfig.Init=null`); tini comes from the image.
- tini forwards signals: "After spawning your process, Tini will wait for signals and forward those to the child process" ([tini README L277-280](https://github.com/krallin/tini/blob/master/README.md?plain=1#L277)). It also makes default handlers work: "`SIGTERM` properly terminates your process even if you didn't explicitly install a signal handler for it" ([README L31-33](https://github.com/krallin/tini/blob/master/README.md?plain=1#L31)).
- Node, with no listener, exits at once: "`'SIGTERM'` and `'SIGINT'` have default handlers on non-Windows platforms that reset the terminal mode before exiting with code `128 + signal number`. If one of these signals has a listener installed, its default behavior will be removed" ([Node `process` docs L695-698](https://github.com/nodejs/node/blob/main/doc/api/process.md?plain=1#L695)). So the container exits with code 143 within milliseconds of SIGTERM.

**No SIGTERM handler in production code (verified).**
- `grep -rn "SIGTERM\|process.on\|process.once" apps/backend/src` returns nothing. The only handler is in a test server: `apps/backend/test/e2e/server.ts:436` (`for (const sig of ["SIGINT","SIGTERM"]) process.once(sig, () => stop.abort())`).
- The hook exists but is unused in production: `cmdServe(svc, signal?)` takes an `AbortSignal` (`apps/backend/src/cli.ts:241`) and merges it with its own `stop` (`cli.ts:363-364`). The real entry calls `cmdServe(svc)` with no signal (`cli.ts:559`; the `isMain` block is `cli.ts:583-590`).
- Even with a signal, a stop does not wait for steps. `cmdServe` waits only for the engine loops (`cli.ts:468`). Step promises live in `Engine.inflight` (`apps/backend/src/engine.ts:204, 334-335`) and nothing awaits that set. The exit-75 path says so: "Steps still running would keep the process alive, so a restart exits now; they run again after it" (`cli.ts:585-587`).
- `recover()` on the next start interrupts the running steps and deletes every leftover sandbox (`apps/backend/src/engine.ts:247-260`).

**How a redeploy is done (verified in the repo).**
- Production: `.github/workflows/deploy.yml` (job `deploy`, `timeout-minutes: 20`, line 58) runs `docker pull` of the validated image, `docker tag "$IMAGE" factory:local`, then `git reset --hard "$TARGET_SHA"` in `/home/tiago/Desktop/repos/factory`, then `docker compose -f deploy/docker-compose.yml up -d --no-build --wait --remove-orphans` (`deploy.yml:75`). Trigger: `workflow_run` after `validate` on `main`, or `workflow_dispatch`.
- Staging: `.github/workflows/deploy-staging.yml:83` runs the same with `--env-file deploy/.env --env-file deploy/staging.env`. Trigger: every non-draft same-repo pull request push (`opened/synchronize/reopened/ready_for_review`) and `workflow_dispatch`. So staging is redeployed on every PR push.
- Manual: `docs/running.md:164, 209, 469, 534` give `docker compose ... up -d --build --wait`. Stop: `docs/running.md:545` gives `docker compose ... down`, and says "Runs resume on the next start: an interrupted step is retried ... and its sandbox is removed."
- Definition change: `serve` exits with code 75 and Docker restarts it; "Steps in progress are interrupted and run again from the start" (`docs/running.md:258`; `cli.ts:239, 587`).

**What `up -d` does to the `factory` container, and whether it waits for steps.**
- Compose: "If there are existing containers for a service, and the service’s configuration or image was changed after the container’s creation, `docker compose up` picks up the changes by stopping and recreating the containers (preserving mounted volumes)" ([`docker compose up` docs, compose_up.md L15-17](https://github.com/docker/compose/blob/main/docs/reference/compose_up.md?plain=1#L15)). The deploy retags `factory:local` to a new image id each time, so the image of `factory` changes and the container is stopped (SIGTERM, then SIGKILL after the grace period) and recreated.
- Consistent with that, observed uptimes on 2026-11-30: `factory-factory-1` up 28 minutes and `factory-staging-factory-1` up 48 minutes, while `factory-postgres-1` is up 6 days and `factory-opensandbox-1` 2 days (`docker ps`). Only the `factory` service is recreated by deploys.
- **Nothing waits for running steps.** `--wait` waits for the *new* container to be healthy (`deploy/docker-compose.yml:123-128`, `start_period: 300s`). No workflow step, script or compose setting drains or checks for running steps first. I found no deploy gate on active runs in `.github/` or `docs/running.md` (grep for `drain`, `graceful`, `redeploy`, `inflight` found nothing relevant).
- Unverified: whether `up -d`'s `--timeout` default of `0` (compose_up.md L66, "Use this timeout in seconds for container shutdown when attached or when containers are already running") means "use the service's grace period" or "no grace". I believe it is "unset", but I did not read the Compose source and did not test, so the 10 s figure for `up -d` recreate is from the docs for `stop`, not observed for `up`.

**How many seconds a handler would have, and what it must do.**
- Default budget: 10 s from SIGTERM to SIGKILL, shared by all in-flight steps. Compose can raise it per service with `stop_grace_period` (spec.md L2199) in `deploy/docker-compose.yml`; that is a two-way door. The deploy job allows 20 minutes (`deploy.yml:58`), and the container's health `start_period` is 300 s, so a long grace period would not break the deploy job. Staging redeploys on every PR push, so a long grace period slows each push to staging by up to that time.
- Longest known operation: a **sandbox snapshot**. ADR 0002 measured "about 3 seconds" for a small test sandbox ([`docs/adr/0002-waits-snapshot-the-sandbox.md:7`](../../../docs/adr/0002-waits-snapshot-the-sandbox.md)). The production config says a real one is far slower: "a repository checkout with dependencies is gigabytes, so the default 180 s limit on a Docker API call is too short under load (run c45ea9: snapshot_runtime_timeout)" (`deploy/opensandbox.toml:26-28`; `api_timeout = 600`). The factory's own snapshot wait is up to 300 s (`apps/backend/src/opensandbox.ts:129, 231, 259`). So "3 s" is a best case; with several in-flight steps, snapshots could also run at the same time on one Docker daemon (not measured).
- Interrupting Claude first (execd `DELETE /command?id=`) needs the command id, which the factory does not store today (see question 7). I did not measure it.
- My inference (not tested): a handler that must finish within 10 s can do only fast, local work: stop starting steps, store each in-flight step's sandbox id (and command id), and call `pause` on each sandbox. It cannot also snapshot a real checkout. See "What it means" below.

### Confidence
- High: stop signal, 10 s default, tini as PID 1, Node default SIGTERM handler, no handler in `apps/backend/src`, the deploy commands, and that nothing waits for steps.
- Medium: that `up -d` recreate uses the 10 s default (docs for `stop`, not read for `up`; not observed).
- Low: the actual time of a snapshot for a real implementer sandbox (no measurement; only the repo's own comment about gigabytes and a 180 s timeout).

### What it means for options (a), (b)
- **(a) keep the sandbox, re-attach:** the stop window does not matter. Nothing has to run at stop time except, ideally, recording the sandbox id and command id (the step row could already hold `sandbox_id` after create). The blocker today is `recover()` deleting the sandboxes (`engine.ts:253-258`), not the grace period. A handler is optional for (a); it is not required.
- **(b) snapshot on SIGTERM:** the default 10 s is not enough to snapshot a real checkout, and the handler does not exist. Two ways out: (1) raise `stop_grace_period` (to something like the 300 s snapshot limit; one line, two-way door), and add the handler plus an await of `Engine.inflight`; or (2) use pause: in the handler `pause` each sandbox (fast, see question 7 point 6), and snapshot after the restart in `recover()`. Way (2) needs OpenSandbox 1.2.1 or later (snapshot from a paused sandbox) and is my own idea, untested.
- A hard crash (kill -9, OOM) skips any handler, so (b) after a hard crash depends on `recover()` snapshotting the surviving container, as the main note already says.

---

## Question 7. OpenSandbox 1.3.0 versus the pinned 1.2.0

**Answer.** Upgrading is not a prerequisite for (a) or (b). The command-survival code is the same in 1.2.0 and 1.3.0. The two changes that help are: a Docker snapshot can be taken from a **paused** sandbox (1.2.1, kept in 1.3.0), which helps (b); and renew no longer races with expiry (1.3.0), which helps (a) when it adopts a sandbox and renews it. There is no API break for the factory's calls, but 1.3.0 flips `execd_run_as_init` to on by default and deprecates the server-proxy path the factory uses.

The factory is pinned to `1.2.0`, and 1.2.1 (2026-11-13) exists between. Release notes of 1.3.0 use 1.2.1 as their baseline; I diffed `release-1.2.0` to `release-1.3.0` directly (1680 commits, 364 files under `components/execd`, `server`, `specs`) and read the 1.2.1 notes for the first step.

Release notes read: [release-1.3.0](https://github.com/opensandbox-group/OpenSandbox/releases/tag/release-1.3.0) (published 2026-11-30T08:15:33Z, not a prerelease) and [release-1.2.1](https://github.com/opensandbox-group/OpenSandbox/releases/tag/release-1.2.1) (2026-11-13T02:04:52Z), through the GitHub API. Also `release-1.3.0-rc.1` to `rc.4` exist; I did not read them.

### Evidence, by topic

**1. Command execution and survival when a client disconnects (execd). No change that matters.**
- Both tags start the command from a context built from `context.Background()`, not from the HTTP request: [OS@1.2.0 `ctrl.go:83-85`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/components/execd/pkg/runtime/ctrl.go#L83) and [OS@1.3.0 `ctrl.go:87-89`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/components/execd/pkg/runtime/ctrl.go#L87). The request context is used only for the event stream: [OS@1.2.0 `controller/command.go:53`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/components/execd/pkg/web/controller/command.go#L53), [OS@1.3.0 `:51`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/components/execd/pkg/web/controller/command.go#L51).
- The comment "Genuine cancellation (timeout, client disconnect, Interrupt). Kill the whole process group" ([OS@1.2.0 `runtime/command.go:315`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/components/execd/pkg/runtime/command.go#L315), [OS@1.3.0 `:313`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/components/execd/pkg/runtime/command.go#L313)) acts on `ctx.Done()` of the `Background`-derived context. By the code above, a client disconnect cannot cancel it. The comment is stale. This answers the "conflict to test" in the main note's open question 1, **by source reading only**. It is not tested.
- Changes in 1.3.0, all inside that file:
  - The process exit is observed in its own goroutine, "independently of blocked init or output callbacks" ([OS@1.3.0 `command.go:337`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/components/execd/pkg/runtime/command.go#L337)). In 1.2.0 `mp.Wait()` ran in the same goroutine as the callbacks. This makes a stuck output write after a disconnect less likely to hold the command bookkeeping. Unverified by test.
  - `cmd.Cancel = nil`: the group watcher owns cancellation (`command.go:244`), so a timeout kills the whole process group.
  - A foreground timeout now reports `CommandTimeout` instead of `CommandExecError` ([spec diff](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/specs/execd-api.yaml); release notes, Execd). The factory's parser (`apps/backend/src/opensandbox.ts:334-344`) reads `exit_code` first and then the `evalue`, and does not read `ename` unless no code exists, so it behaves the same.
  - Output lines above 16 MiB are split instead of killing execd; `GET /command/{id}/logs` is capped at 16 MiB per read (release notes, Execd).
- The factory reaches execd through the OpenSandbox server's proxy (`opensandbox.ts:290-292`: `use_server_proxy: "true"`). The disconnect path is therefore client to server proxy to execd. The proxy code is in `api/proxy.py`; its 1.2.0-to-1.3.0 diff has no change to stream or disconnect handling (read the whole diff). Not tested.

**2. Background commands, command status and re-attach. No functional change; one doc fix.**
- `GET /command/status/{id}` works for a foreground command: the runtime stores a `commandKernel` with `isBackground: false` ([OS@1.3.0 `command_status.go:57`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/components/execd/pkg/runtime/command_status.go#L57), same in 1.2.0).
- `GET /command/{id}/logs` works only for a *background* command: it returns an error for a foreground one ([OS@1.2.0 `command_status.go:87`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/components/execd/pkg/runtime/command_status.go#L87), [OS@1.3.0 `:93`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/components/execd/pkg/runtime/command_status.go#L93)). So (a) with a foreground `claude -p` can ask for status but not read the log. It needs `background: true`, or a sentinel file.
- The command registry is an in-memory map in execd (`commandClientMap`). I did not find persistence. It is lost if execd or the container restarts. The command id comes in the stream's `init` event; 1.3.0 adds `OnCommandAllocated` only for log correlation (`runtime/command_common.go:42-48`; `controller/sse.go:87`), not a response header. The factory ignores `init` events today (`opensandbox.ts:325-347`).
- Log cursor: the 1.2.0 spec text says "0-based line cursor" ([OS@1.2.0 `specs/execd-api.yaml:552`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/specs/execd-api.yaml#L552)), but the 1.2.0 code already treats the cursor as a **byte offset** ([OS@1.2.0 `command_status.go:75-80`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/components/execd/pkg/runtime/command_status.go#L75)). 1.3.0 corrects the spec text (byte offset, 16 MiB cap per read; [OS@1.3.0 `execd-api.yaml:533`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/specs/execd-api.yaml#L533)). A client written against 1.2.0 must use byte offsets, not lines. This corrects the main note, which read the line wording.
- Retention: "Completed background command output is retained for at least 24 hours" (spec, same in both). Unchanged.
- 1.3.0 SDKs fail a foreground stream that ends without a completion event. The factory already does this (`opensandbox.ts:362`). The factory does not use the SDKs.

**3. Snapshots (create, restore, list, delete, size, TTL). One change that helps (b).**
- **Create from a paused sandbox (1.2.1, kept in 1.3.0):** release notes 1.2.1, Server: "Allow Docker snapshots directly from paused sandboxes". In code: Docker snapshot runtime accepts `Running` and `Paused` ([OS@1.3.0 `docker/snapshot_runtime.py:123-130`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/services/docker/snapshot_runtime.py#L123)). In 1.2.0 the service required a running source (`_ensure_source_sandbox_running`, replaced in the diff by `_ensure_source_sandbox_state`).
- **New `mode: full | rootfsOnly`** on create and read. Docker returns `409 UNSUPPORTED_RUNTIME` for `rootfsOnly`; `full` is the default. The factory sends `{}` (`opensandbox.ts:229-232`), which stays valid. Docker snapshots are filesystem-only in both versions (spec text above: "Docker and Kubernetes snapshots capture the filesystem only and do not restore running processes").
- **Delete conflict rollback (1.3.0):** when `DELETE /snapshots/{id}` is rejected with `409 SNAPSHOT::DELETE_CONFLICT`, the record goes back from `Deleting` to its prior state instead of staying in `Deleting` and being deleted at the next recovery ([OS@1.3.0 `snapshot_service.py:333-378, 567`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/services/snapshot_service.py#L567)). The factory logs any status outside 200/202/204/404 as a warning (`opensandbox.ts:267`). Records already stuck in `Deleting` stay as they are (release notes, Upgrade).
- **Startup recovery (1.3.0):** unfinished `Creating`/`Deleting` snapshots are walked with a keyset cursor instead of stopping at 200 rows ([OS@1.3.0 `snapshot_service.py:675`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/services/snapshot_service.py#L675)). It only matters with more than 200 unfinished records.
- **Size and TTL:** I found no size or TTL field for snapshots in `specs/sandbox-lifecycle.yml` at 1.3.0 (grep for ttl/expires near the snapshot schemas), and no TTL code in `snapshot_service.py` or `docker/snapshot_runtime.py`. Snapshot disk size per snapshot is not reported by the API. Both questions stay as in ADR 0002 (not measured). The diff shows no change in how Docker stores snapshots (`docker commit`).

**4. Sandbox expiry and renewal. One fix that helps (a).**
- 1.3.0 serializes Docker renewal with the per-sandbox lifecycle lock "so a concurrently firing expiration can no longer delete a just-renewed sandbox" (release notes, Server; code: [OS@1.3.0 `docker_service.py:1427-1435`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/services/docker/docker_service.py#L1427)). Option (a) would renew an adopted sandbox right after a restart, possibly near its expiry, so this fixes a race it could hit.
- Renew semantics: `timeout_seconds`/`expiresAt` sets the expiry *from now*, not added to the current one (1.3.0 notes, SDKs/Python MCP docs; spec `RenewSandboxExpirationRequest` takes an absolute `expiresAt`, unchanged).
- Unchanged: a sandbox whose expiry already passed when the server (re)starts is terminated at startup (`_restore_existing_sandboxes`, the `expires_at <= now` branch; [OS@1.3.0 `docker_service.py:451-`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/services/docker/docker_service.py#L451)). The factory sets the TTL to the step timeout plus 600 s (main note), so a long outage deletes the sandbox.

**5. Server restart behavior and how the server treats existing containers. One behavior change (1.2.1).**
- Same in both: on start the server lists all containers, rebuilds expiration timers from their labels, expires the already-expired, and removes orphan egress sidecars. It does not stop or remove running sandboxes.
- Changed in 1.2.1, kept in 1.3.0: if listing containers fails, 1.2.0 logged a warning and went on with no timers ([OS@1.2.0 `docker_service.py:467`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/server/opensandbox_server/services/docker/docker_service.py#L462)); 1.2.1+ logs an error and **raises**, so the server fails to start ([OS@1.3.0 `docker_service.py:462`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/services/docker/docker_service.py#L451)). Release notes 1.2.1: "Fail startup when Docker expiration enforcement cannot be restored, except for concurrently removed containers". The OpenSandbox container has `restart: unless-stopped` (`deploy/docker-compose.yml:52`), so it retries.
- Not changed by the diff: the snapshot store (SQLite at `/var/lib/opensandbox/opensandbox.db` in the `opensandbox-data` volume, `deploy/opensandbox.toml:20-22`).
- 1.3.0 `docker.publish_host` change: "setting `[docker].publish_host` makes the server dial published ports at that address" (release notes, Upgrade; code [OS@1.3.0 `docker/networking.py:440`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/services/docker/networking.py#L440): when `publish_host != "0.0.0.0"` it returns `publish_host`). The factory sets `publish_host` to the host gateway IPv4 (`deploy/opensandbox.toml:33`, replaced by `opensandbox-start.sh`) and also `host_ip = "host.docker.internal"` (line 29). These probably resolve to the same address, but this is the one change in the server's path to every sandbox. **Unverified; needs a smoke test.**

**6. The `pause` / `resume` API. No change for Docker.**
- The 1.2.0-to-1.3.0 diff of `docker_service.py` has no hunk in `pause_sandbox` or `resume_sandbox` (now at `docker_service.py:1226, 1328`); the spec diff has no change to the pause/resume paths. The 1.3.0 changes are Kubernetes-only: refuse pause on completed `BatchSandbox` and on gVisor (release notes, Server/Upgrade).
- On Docker, `pause` is `container.pause()` (a cgroup freeze), plus the same for the egress sidecar (`docker_service.py:1258, 1292`). My inference, not tested: a pause is fast (no data copy), and with 1.2.1+ the paused sandbox can be snapshotted later. A paused sandbox's expiry timer still runs (nothing in the diff changes that).

**7. Other changes that touch the factory's configuration (`deploy/opensandbox.toml`, `docker-compose.yml`).**
- **`[runtime] execd_run_as_init` default flips `false` to `true`** ([OS@1.2.0 `config.py:1248-1249`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.2.0/server/opensandbox_server/config.py#L1248), [OS@1.3.0 `config.py:1360-1374`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/config.py#L1360); `container_ops.py:325-326` injects `EXECD_INIT=1`). `deploy/opensandbox.toml` does not set it, so new sandboxes would run execd as PID 1 ("`execd --init` owns the sandbox process tree"). Release notes: set `execd_run_as_init = false` to keep the classic topology. Whether init mode works with the factory's dropped capabilities (`drop_capabilities` includes `SYS_ADMIN`, `SYS_PTRACE`; `no_new_privileges = true`, `opensandbox.toml:36-37`) on Docker: **unverified**. The notes only name Kubernetes `BatchSandbox` for the `SYS_ADMIN` rejection. Also unverified: how a sandbox restored from a snapshot made under the old topology behaves under the new default.
- **Server proxy path is deprecated (maintenance mode since 2026-11-02)**: `use_server_proxy` is marked deprecated in the spec; the proxy adds a `Deprecation` header and logs a warning once ([OS@1.3.0 `api/proxy.py:123`](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/api/proxy.py#L123); release notes 1.2.1 Server). It still works. The only hard rejection is `400 INVALID_PARAMETER` for port 44772 when `[execd].auth_signing_key_file` is set (`proxy.py:413`); that is a Kubernetes option and is not set in the factory's config. The factory calls the proxy for every execd request (`opensandbox.ts:290-292`), so this is a future risk, not a break now.
- **Image and config pins to bump together:** `opensandbox/server:release-1.2.0` (`docker-compose.yml:51`), `execd_image` (`opensandbox.toml:18`) and egress `image` (`opensandbox.toml:44`) all say `release-1.2.0`.
- **Request validation (1.2.1):** closed request objects reject unknown fields with 422 (1.2.1 notes, Upgrade). The factory's create body is `image|snapshotId, entrypoint, timeout, resourceLimits, env, metadata, networkPolicy{defaultAction:"deny", egress[{action,target}]}, volumes[{name, mountPath, readOnly, pvc{claimName, createIfNotExists}}]` (`opensandbox.ts:30-76`). Top-level and `Volume` fields match the 1.3.0 spec (`Volume` has `additionalProperties: false` with `name, host, pvc, ossfs, mountPath, readOnly, subPath`). I did not re-check the `PVC` subfields or run a create against 1.3.0, so a field the factory sends could still be rejected: **unverified**.
- **Egress (classic `dns+nft`, which the factory uses):** 1.3.0 tracks DNS leases per domain, returns `SERVFAIL` instead of `NOERROR` when an nftables install fails or tracking overflows, and makes a rule with a trailing dot (`pypi.org.`) take effect ("review deny rules under default-allow policies"). The factory uses default-deny with allow rules, so the last point should not matter. Not durability-related.
- **Removed:** DevOps routes `diagnostics/inspect|summary` and the scope-less `diagnostics/logs|events`. The factory calls none of them (`opensandbox.ts` calls only sandboxes, snapshots, execd command, files, endpoints). Starlette-raised 404/405/400 now come in the `{code,message}` envelope instead of `{detail}`; the factory prints the response text and does not parse it.

### Breaking changes to the API the factory calls (`apps/backend/src/opensandbox.ts`)

| Call | Used at | 1.3.0 change | Breaks? |
|---|---|---|---|
| `POST /sandboxes` | `:166` | 1.2.1 rejects unknown fields (422); `409` instead of `504` for K8s only | No by field names; not run (unverified) |
| `GET /sandboxes/{id}`, `GET /sandboxes` (page, pageSize) | `:180, :276` | list pagination helper refactored; same shape | No (not run) |
| `DELETE /sandboxes/{id}` | `:218` | docs only: 204 means accepted; on Docker the container is already removed | No |
| `POST /sandboxes/{id}/snapshots`, `GET/DELETE /snapshots/{id}` | `:229, :246, :265` | adds `mode`; delete-conflict rollback | No |
| `GET /sandboxes/{id}/endpoints/44772?use_server_proxy=true` | `:290` | deprecated, still works | No |
| execd `POST /command` (foreground) | `:315` | `CommandTimeout` event name; 16 MiB line split; exit observed independently | No |
| execd `/files/upload`, `/files/download` | `:371, :385` | 1.2.1 stages uploads before rename (needs a writable directory; overwrite may need about 3x the file size; interrupted writers can leave `.osb-upload-` files) | Possible disk and name effects; not tested |
| execd `/ping` | `:201` | none seen | No |

### Confidence
- High: release dates and notes, the code facts cited by line at the exact tags (execd context, status/logs behavior, renew lock, restore-on-start, `execd_run_as_init` default, paused snapshots).
- Medium: "no change that matters" for survival on disconnect and for the proxy path. This is a source reading plus the diff; I did not run an experiment (rules of this task).
- Low / unverified: init mode with the factory's dropped capabilities, the `publish_host` dial path, whether every field the factory sends is accepted by the 1.2.1+ validators, and anything about size or TTL of snapshots.
- I read only `release-1.3.0`, `release-1.2.1` and their diffs. I did not read the `rc.1` to `rc.4` notes or the 1.1.x notes.

### What it means for options (a), (b)
- **Prerequisite?** No for both. The execd survival behavior that (a) depends on, and the Docker snapshot path that (b) depends on, are the same in 1.2.0 and 1.3.0 apart from the points below. All experiments in the main note's open questions can run on the pinned `1.2.0`.
- **Helps (a):** the renew-versus-expiry lock fix (1.3.0). Nothing else; the log endpoint still rejects foreground commands, and the command registry is still in memory. The command id and the log cursor semantics are the same: store the id from the `init` event or use `background: true`, and treat the log cursor as a byte offset.
- **Helps (b):** snapshot from a **paused** sandbox (1.2.1). It allows a fast `pause` inside a short stop window and a slow `docker commit` after the restart. It also freezes the container before the commit, which may reduce the chance of a half-written last JSONL line (hypothesis, untested). This needs at least 1.2.1.
- **Risk if upgraded:** `execd_run_as_init` default and the `publish_host` dial path change what every sandbox does. If upgrading, set `execd_run_as_init = false` first, bump the three `release-1.2.0` pins together, and smoke-test create, run, snapshot, restore and delete on staging (`factory-staging` has its own OpenSandbox container, `docker ps`).
- **Do not bundle the upgrade into the durability change.** It is a separate decision with its own test.

---

## Open items left by this spike

1. Test, on the pinned `1.2.0` image: a foreground command survives a dropped client (through the server proxy, as the factory calls it). This is the main note's open question 1. Source says yes in both versions.
2. Measure the time of `pause` and of `snapshot` for a real implementer sandbox (a checkout with dependencies), and how many run at once. This decides whether a 10 s window can hold either.
3. Confirm `docker compose up -d` stop timing for a recreate (does it use 10 s, or `-t 0`).
4. If upgrading: smoke-test `execd_run_as_init`, the `publish_host` path and the create body against 1.3.0 on staging.
5. Not read: rc notes, 1.1.x notes, the OSEP-0018 text (the file was not found at `oseps/0018-execd-as-init.md` in the 1.3.0 tree; I did not search for its path).

## Sources not from the primary tree (all primary or official docs)
- Docker CLI docs: https://github.com/docker/cli/blob/master/docs/reference/commandline/container_stop.md
- Compose spec: https://github.com/compose-spec/compose-spec/blob/main/spec.md
- Compose `up` docs: https://github.com/docker/compose/blob/main/docs/reference/compose_up.md
- tini README: https://github.com/krallin/tini/blob/master/README.md
- Node `process` docs: https://github.com/nodejs/node/blob/main/doc/api/process.md
- These were read from `main`/`master` on 2026-11-30, not from the version the factory runs (Docker 29.1.3, Compose v5.3.1 on this host, from `docker info` / `docker compose version`). I did not check that the cited wording is the same for those versions.
