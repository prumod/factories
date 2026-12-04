# T1: stand-in `claude -p` survives a client disconnect, and an exit sentinel is readable afterwards

Run date: 2026-11-30. Stand-in process, no token. Real `claude -p` is still not run in a sandbox (needs a secret; "unverified" below).

**Answer:** Yes. In 2 of 2 runs (client `SIGKILL`, and TCP drop) a 130 s stand-in finished after the client was gone; `transcript.jsonl` was complete and gap-free (132 of 132 lines), `stderr.txt` was empty, and a fresh process read the `.exit` sentinel (`0`) and `result.json` through the file API.

## Evidence

Setup (all private; the live factory was not touched):

| Item | Value |
|---|---|
| Server | `opensandbox/server:release-1.2.0`, compose project `spike1`, port 18091, sandbox ports 44000-44500, `deploy/opensandbox.toml` copied (`publish_host` placeholder filled by the same start script) |
| Sandbox | `node:22-bookworm-slim`, uid/gid 1000, egress allow only `example.com` (as the factory builds it) |
| Client | The repo's own `opensandbox.ts` (copy at `/tmp/spike-1/lib/`), `run()` with `background:false`, through the server proxy (`use_server_proxy=true`, as in the factory), timeout 600 s |
| Stand-in | `/tmp/spike-1/standin.js`: 130 s; one JSON line per second, one `write()` per line, to stdout; every 10th second a request on an HTTPS keep-alive socket to `example.com` (the held outbound stream); at the end writes `result.json` and exits 0 |
| Command | same shape as `claude.ts:41` plus the sentinel under test: `unset ANTHROPIC_API_KEY; cd /workspace/repo && node /workspace/standin.js > /workspace/transcript.jsonl 2> /workspace/stderr.txt; echo $? > /workspace/.exit.tmp && mv /workspace/.exit.tmp /workspace/.exit` |

Timeline (seconds from test start; the client dropped at about 33 s):

| Run | Before drop | After drop (+5 s) | At 150 s |
|---|---|---|---|
| A: client `SIGKILL` | no `.exit`, 30 lines | no `.exit`, 36 lines (still writing) | `.exit`=0, 132 lines |
| B: TCP drop (proxy sockets destroyed; client got `ECONNRESET`) | no `.exit`, 30 lines | no `.exit`, 36 lines | `.exit`=0, 132 lines |

Verdict printed by `verify.ts`, run as a separate process with a new client, in both runs:
`{"exit":"0","lines":132,"parsed":132,"seqContiguous":true,"trailingPartial":false,"lastType":"result","stderrBytes":0,"result":"{\"ok\":13,\"fail\":0,\"lines\":132}","pass":true}`

Observations:
- The outbound HTTPS requests kept succeeding across the drop (13 ok, 0 fail in each run), so the egress sidecar and the held connection are unaffected by losing the client.
- The sentinel is written by the same `sh -c` that started the process, so the shell also survives the disconnect. `mv` makes the sentinel appear whole or not at all.
- Before the sentinel exists, a reader cannot tell "still running" from "dead" with the sentinel alone. Spike A's `/proc` scan, or a heartbeat (mtime of `transcript.jsonl`), fills that gap. Not built here.
- The new client has no handle on the old command: the factory's `run()` never keeps the command id (it is only in the stream's `init` event). Outcome must come from files.

Raw logs: `/tmp/spike-1/run_kill.log`, `/tmp/spike-1/run_tcp.log`, `/tmp/spike-1/rerun_1.log`.

## Confidence

High for the stand-in (2 of 2, same result as spike A's 4 of 4 shell-loop variants, now with a held outbound socket and the real redirect shape). Medium that real `claude -p` behaves the same: it is an ordinary child of `sh -c`, but a real run was not made (unverified). Not tested: a client drop longer than the execd request `timeout`; a drop of the orchestrator container itself (T4 and the `recover()` code path); the container surviving an OpenSandbox server restart.

## Effect on options (a), (b), (c)

- **(a) keep the sandbox and re-attach:** confirmed as workable. After a restart the new orchestrator can find the work finished (`.exit` present, `result.json`) or still running (no `.exit`, transcript growing). It needs: (1) the sentinel written by the wrapper; (2) `recover()` must stop deleting `ownSandboxes()` for steps with a recorded `sandbox_id` and a live agent; (3) a poll loop on files, not on the stream.
- **(b) snapshot then `--continue`:** not needed for a restart that keeps the sandbox; stays the fallback for a lost container.
- **(c) periodic checkpoints:** not needed for an orchestrator-only restart; still useful if the sandbox host dies.

## Rerun:

`/tmp/spike-1/rerun.sh` (starts project `spike1` if it is not up; set `DOWN=1` to stop it afterwards). It runs the drop in both modes and prints one `RESULT <mode> PASS|FAIL` line each. Pass rule: both lines say `PASS`, meaning the stand-in finished, the transcript has at least 120 contiguous parsed lines and no partial last line, `stderr.txt` is empty, and `.exit` reads `0` from a fresh client. Takes about 5 minutes.
