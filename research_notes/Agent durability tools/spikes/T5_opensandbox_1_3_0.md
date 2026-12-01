# T5: OpenSandbox 1.3.0 against 1.2.0, with the factory's settings

Run date: 2026-11-30. Private stacks on the shared Docker host: `spike1` (`opensandbox/server:release-1.2.0`, port 18091) and `spike5` (`opensandbox/server:release-1.3.0`, port 18092, sandbox ports 45000-45500). Both use the factory's `deploy/opensandbox.toml` (copied): `publish_host` filled with the host gateway `172.17.0.1` by the same `opensandbox-start.sh`, `host_ip = "host.docker.internal"`, `drop_capabilities` (`SYS_ADMIN`, `SYS_PTRACE`, `NET_ADMIN`, `NET_RAW`, ...), `no_new_privileges = true`, `pids_limit = 4096`, `[egress] mode = "dns+nft"`. Only the three image tags changed to `release-1.3.0` (server, `execd_image`, egress). The client is the repo's own `opensandbox.ts` (server-proxy path, `use_server_proxy=true`), the same scripts as T1 and T3. Docker 29.1.3.

**Answer:** On 1.3.0, with the factory's config, every call the durability work needs worked: create, foreground run, client drop (SIGKILL and TCP drop, 2 of 2 PASS), snapshot, restore, snapshot delete. `execd_run_as_init` defaults to true and changes the sandbox's PID 1 (execd instead of `bootstrap.sh`) without breaking anything tested, and `publish_host` dialing works. Two restores failed on 1.3.0 (HTTP 500, "Egress sidecar container failed to start"). For the second, the server log names the cause: the server picked a host port that was already bound (`Bind for 172.17.0.1:45344 failed: port is already allocated`). That is a port-allocation collision, not a 1.3.0 behavior; spike A saw the same message on 1.2.0.

## Evidence

Side by side (1.2.0 numbers are T1 and T3; 1.3.0 are this note; N=3 trials for medians unless marked):

| Step | 1.2.0 | 1.3.0 default (`execd_run_as_init` = true) | 1.3.0 `execd_run_as_init = false` |
|---|---|---|---|
| Server start with factory config | ok | ok (`publishing sandbox ports on 172.17.0.1`) | ok |
| `create` through the factory client (body unchanged: image, entrypoint, limits, env, metadata, default-deny egress policy with `allow example.com`) | ok, about 2.5 s | ok, 2.9 s | ok, 3.0 s |
| Foreground `run`, uid/gid 1000 | ok | ok (`probe.log`, exit 0, `me: 1000:1000`) | ok |
| Client dropped mid-run (stand-in, 130 s), by `SIGKILL` | PASS (T1) | PASS | PASS |
| Client dropped by TCP reset | PASS (T1) | PASS | not run |
| Snapshot, repo only (5.4 MB), median of 3 | 4.1 s, paused 1.6 s | 4.1 s, paused 1.5 s | 4.1 s, paused 1.6 s |
| Restore, repo only | 4.3 s | 2.3 s | 2.4 s |
| Snapshot delete, repo only | 0.06 s | 0.07 s | 0.07 s |
| Files in restored sandbox, repo only | 452 of 452 | 452 of 452 | 452 of 452 |
| Snapshot, 1 GB of `node_modules` (69,576 files) | 94.5 s, paused 91.0 s (3 trials) | **trial run 1: snapshot 94 s ok, restore failed** (below); rerun, 3 trials: 92.5 s, paused 89.2 s | not run |
| Restore, heavy | 4.5 s (3 of 3 ok) | 3 of 3 ok on the rerun (2.7 s median), 1 failure in the first run | not run |
| Snapshot delete, heavy; disk freed | 1.4 s; 1370 MB back | 1.35 s; 1372 MB back | not run |

### `execd_run_as_init`

`/tmp/spike-5/probe.ts` (create, run one command that prints PID 1 and the process list, delete):

```
default (init on)   pid1: /opt/opensandbox/execd --init -- sh -c mkdir -p /workspace /home/agent && chown ... ; exec tail -f /dev/null
                      1 execd --init ...   27 tail -f /dev/null   31 bash -c <the command>
init off            pid1: /bin/sh /opt/opensandbox/bootstrap.sh sh -c mkdir -p /workspace ... ; exec tail -f /dev/null
                      1 bootstrap.sh   20 /opt/opensandbox/execd   21 tail -f /dev/null   34 bash -c <the command>
```

With init on, execd is PID 1 and parents the sandbox entrypoint and each command. It works with the factory's dropped capabilities (`SYS_ADMIN`, `SYS_PTRACE`) and `no_new_privileges` on Docker. The 1.2.0 topology was not probed (it should match "init off"; unverified). A sandbox restored from a snapshot made by a 1.2.0 server and restored by a 1.3.0 server was not tested (separate server databases); a snapshot and restore within 1.3.0 under init mode works (rows above).

### `publish_host`

The server logged `publishing sandbox ports on 172.17.0.1` and every execd call the client made through the server proxy worked (create, run, upload, download, snapshot, restore). So the 1.3.0 change that makes the server dial `publish_host` did not break the factory's setup on this host. `host_ip` and `publish_host` resolve to the same gateway here.

### Server-proxy deprecation

The factory calls execd through the server (`use_server_proxy=true`). Every call worked. The 1.3.0 server logs one warning per run (`/tmp/spike-5/out_*/server_warnings.txt`): `opensandbox_server.api.proxy: The sandbox server proxy (/sandboxes/{id}/proxy/{port}) is deprecated and in maintenance mode: no new features, ...`. No call failed because of it. This is a future risk for the factory, which uses the proxy for every execd call; not a break today.

### The failures: a host-port collision

Two restores failed with `HTTP 500 {"code":"DOCKER::SANDBOX_START_FAILED","message":"Egress sidecar container failed to start."}`:

1. First run, heavy, trial 1 (after a 94 s snapshot). The server log was lost when I stopped the stack. The script crashed and left the source sandbox, its sidecar, one snapshot and one runtime volume; I deleted all four by exact id through the 1.3.0 server's API (verified gone).
2. Validation rerun, default variant, light, trial 3 (`evidence_port_collision.log` and `evidence_port_collision_server_warnings.txt` in `/tmp/spike-5/`). The server log line, trimmed: `sandbox=7b302246... | action=start egress sidecar | duration=321.73 | error=500 ... ("failed to set up container networking: driver failed programming external connectivity on endpoint sandbox-egress-7b302246... : Bind for 172.17.0.1:45344 failed: port is already allocated")`, followed by `cleanup egress sidecar`. The script's failure handler then deleted the snapshot; the server removed the half-created sidecar.

Same message as spike A's failure on 1.2.0 (`Bind for 172.17.0.1:43359 failed`). The server chooses a port from `port_range_min` to `port_range_max` and Docker rejects it when another container already holds it. The factory's live and staging servers use the **same** range, 40000 to 41000 (`deploy/opensandbox.toml`), on the same host, so their sandboxes can collide with each other as well as within one server (not tested). Counting restores in the runs above (not the retry run): 2 failures in 17 attempts on 1.3.0, and 0 in 15 on 1.2.0 (T3 and its rerun; spike A saw one on 1.2.0 while two scripts ran together). Too few to say the versions differ; the cause does not depend on the version.

Design consequence: a `create` or `restore` can fail with a 500 at random; a step that fails on it is counted toward `max_step_retries` and retried. The engine's existing fall-back for a failed restore (`sandboxEntry`) and the retry cover it. A cheap hardening, outside this work, is a separate `port_range` for staging and a client retry on `DOCKER::SANDBOX_START_FAILED`.

## Confidence

High that the listed calls work on 1.3.0 with this config (each repeated, same result). High that the one failure with a captured log is a port collision; the first failure's log was lost, so "same cause" for it is an inference. Not enough restores to compare reliability between versions. Not tested: the `volumes` field with `pvc` (the `factory-agent-tools` mount; no tools volume was mounted), a real `claude` run, `renew-expiration`, a server restart on 1.3.0 (see the X1 note), snapshot from a *paused* sandbox (1.2.1 feature), execd's own request `timeout` after a drop.

## Effect on options (a), (b), (c)

- **(a) re-attach:** 1.3.0 is not required: the drop test passes on both. 1.3.0 adds the renew-versus-expiry lock fix (spike C) which matters when an adopted sandbox is renewed near its expiry; the route is `POST /v1/sandboxes/{id}/renew-expiration` (read in the 1.3.0 server source in my own container; the factory client has no `renew` today).
- **(b) snapshot then `--continue`:** snapshot, restore and delete timings did not change in 1.3.0. The paused time is still nearly the whole snapshot (89 s for 1 GB).
- **(c) checkpoints:** unaffected.
- **Upgrade:** if the stack goes to 1.3.0, the `execd_run_as_init` default and `publish_host` change are survivable on this config; pinning `execd_run_as_init = false` keeps the 1.2.0 topology if a person prefers no change. Bump `server`, `execd_image` and the egress image together.

## Rerun:

`/tmp/spike-5/rerun.sh` (starts `spike5` per variant and stops it; takes about 20 minutes; it refuses to start a server while a host sandbox is past its expiry label). Pass rule: it exits 0, which needs every `RESULT ... PASS` line from `t1.ts` and, per variant, a `SUMMARY light` with `all gone=true` and no `TRIAL FAILED` within 2 attempts (a port collision is random; the first failed attempt is kept in `out_<variant>/t3_light.attempt1.log`). The heavy trial (default variant only; `SKIP_HEAVY=1` skips it, about 8 minutes then) is printed but does not decide the exit code. History: the first full run exited 1 on this collision, which is how the cause was captured; the rerun with the retry rule is in `/tmp/spike-5/rerun_5b.log`.
