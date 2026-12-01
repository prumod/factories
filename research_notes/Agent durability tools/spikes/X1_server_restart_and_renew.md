# X1: restarting the OpenSandbox server, and renewing a sandbox's expiry

Extra experiments, not in the contract's T1 to T5 list. I ran them because the proposal depends on both answers. Run date 2026-11-30, private stacks `spike1` (`release-1.2.0`, :18091) and `spike5` (`release-1.3.0`, :18092) as in T1 and T5, the repo's own client, Docker 29.1.3.

**Answer:** (1) Restarting the OpenSandbox server container (`docker restart`) does not touch running sandboxes or their commands: a 100 s stand-in kept running, the sandbox was still listed after the server was healthy again (11 s), the file API and exec worked through the restarted server, and the stand-in finished with exit 0 and a complete transcript, on 1.2.0 and on 1.3.0 (2 of 2 PASS). The orchestrator's own long call fails with `ECONNRESET` at the restart, as in a client drop. (2) `POST /v1/sandboxes/{id}/renew-expiration` with body `{"expiresAt": "<ISO time>"}` returns 200 and sets the expiry to that absolute time, later or earlier, on both versions.

## Evidence

**Server restart** (`/tmp/spike-x1/x1.ts`, wrapper `rerun.sh`): a sandbox with the T1 stand-in (100 s, `STANDIN_SECONDS` passed in `envs`), started as a foreground command by a separate client process. At 24 s: `docker restart <server container>`.

| | 1.2.0 | 1.3.0 |
|---|---|---|
| Client call at the restart | `ECONNRESET` | `ECONNRESET` |
| Server healthy again after | 11 s | 12 s |
| Sandbox listed after restart | yes | yes |
| Probe through the restarted server | `lines=32 exit=none` (still running; 20 lines at 23 s) | same |
| Sandbox and egress containers | Up since creation, not restarted | same |
| At 125 s | `exit=0 lines=102`, last event `result` | same |
| Verdict | `RESULT PASS` | `RESULT PASS` |

A first attempt printed `RESULT FAIL` on both versions because my script did not pass the 100 s run length into the sandbox (the stand-in ran its 130 s default and was not finished at 125 s). The sandbox, the probe and the listing were fine there too. Fixed (`envs:{STANDIN_SECONDS:"100"}`) and rerun: the table above. Logs: `/tmp/spike-x1/run_120.log`, `run_130.log`.

**Renew** (`/tmp/spike-x1/renew.ts`): create with a 600 s TTL, read `expiresAt`, renew to now + 1 h, read again, renew to now + 2 min, read again.

```
after create (ttl 600 s): 200 expiresAt= 16:14:36   -> renew to 17:04:39 -> 200 {"expiresAt":"17:04:39.356000Z"}
after renew: 17:04:39      renew to EARLIER 16:06:39 -> 200, expiresAt= 16:06:39
```

Same on both versions (`renew_120.log`, `renew_130.log`). The factory client has no `renew` method today (`opensandbox.ts`).

## Confidence

High for both (2 of 2 each, same result on two versions). Not tested: a server restart while the factory's own server-proxy stream is mid-request beyond the `ECONNRESET` shown; a server restart that takes longer than a sandbox's expiry (spike C: on start the server ends sandboxes whose `expires-at` has passed); a server that is down for minutes; renew past `max_sandbox_timeout_seconds` (14400 in the factory's config).

## Effect on options (a), (b), (c)

- **(a)** A deploy that recreates only the OpenSandbox server does not lose agent processes, so re-attach also covers it. The one thing to guard: an orchestrator call that fails with a transport error is not evidence that the agent died (see the proposal, "the call is only one way of waiting").
- **Renew** is the missing piece for adopting a sandbox after an outage: set `expiresAt` to now + remaining step time + margin.
- **(b), (c)** unaffected.

## Rerun:

`/tmp/spike-x1/rerun.sh` (about 5 minutes; refuses to restart a server while a host sandbox is past its expiry label), then `bun /tmp/spike-x1/renew.ts <port> <key>` against a running stack (`spike1`: 18091 and `spike-1-throwaway-key`; `spike5`: 18092 and `spike-5-throwaway-key`). Pass rule: `rerun.sh` prints `RESULT PASS` for both servers and exits 0; `renew.ts` prints `RESULT PASS`.
