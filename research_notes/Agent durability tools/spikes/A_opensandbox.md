# Spike A: OpenSandbox `release-1.2.0` experiments for the durability options

Run date: 2026-11-30. Every answer below comes from an experiment on a private OpenSandbox server, not from reading source. Exceptions are marked.

## What was tested

| Item | Value |
|---|---|
| OpenSandbox server | `opensandbox/server:release-1.2.0`, package version `1.2.0`, image `sha256:25bebdcf1cf7724eb923faecbdbbf82d4038c6ab35c736151574726d14006f30` |
| execd image | `opensandbox/execd:release-1.2.0`, `sha256:c75836c46ef4302afccec182d5d7339eb2f905f51e3d73b7aa17bb76c832526c` |
| Egress sidecar | `opensandbox/egress:release-1.2.0`, `sha256:a3d30246e557525f3fa44d16226258268cea175532e652822bd1eb4e83e0f54d` |
| Sandbox image | `node:22-bookworm-slim` (`be979e5523c7`), the image the live factory's sandbox uses |
| Docker | 29.1.3, containerd image store (`io.containerd.snapshotter.v1`, overlayfs), kernel 7.0.0-43 |
| Server config | Copy of `deploy/opensandbox.toml`. Only change: `port_range_min/max = 43000/43500` (the live factory uses 40000-41000). Compose project `spikea`, host port 18090, own volume, API key invented for the test |
| Client | The repo's own `apps/backend/src/opensandbox.ts`, copied to `/tmp/spike-a/lib/` and run with Bun. Same API path as the factory: `POST /sandboxes` with the factory's body (egress policy, uid/gid 1000, entrypoint `tail -f /dev/null`), `run()` with `background:false`, `upload`, `download`, `snapshot`, `restore`, `deleteSnapshot` |
| Not mounted | The `factory-tools` volume. No real `claude` run (it needs a secret). Stand-ins: shell loops and `node` writers |

Scripts and raw logs are in `/tmp/spike-a/` (`q1.ts`, `client.ts`, `q2.ts`, `q4.ts`, `q5b.ts`, `q1_*.log`, `q4_*.log`, `events_*.log`). They are outside the repo and not part of this change.

---

## Q1. Does a foreground command survive a client disconnect?

**Answer: yes, in all four variants.** The process kept running, wrote its redirected output, and finished.

**Evidence.** Command, run through `OpenSandbox.run()` (`background:false`, `timeout` 300 s), stdout and stderr redirected to files as in `claude.ts:41`:

```
# "plain"
unset ANTHROPIC_API_KEY; cd /workspace && sh -c 'i=0; while [ $i -lt 90 ]; do echo tick $i; i=$((i+1)); sleep 1; done; touch /tmp/done' > /workspace/out.txt 2> /workspace/err.txt
# "setsid": the same, but  cd /workspace && setsid nohup sh -c '...' > out.txt 2> err.txt < /dev/null   (still a foreground call: no trailing &)
```

The client was disconnected at about 10 s. A separate `run()` call polled the sandbox afterwards.

| Variant | How the client was cut | State at +20 s | State at +70 s | State after 90 s |
|---|---|---|---|---|
| plain | client process `SIGKILL` (the kernel closes the socket) | `out.txt` at `tick 19`, `done` absent | `tick 70` | `/tmp/done` present, `out.txt` has 90 lines `tick 0`..`tick 89`, `err.txt` 0 bytes |
| plain | all sockets of a local TCP proxy destroyed (client got `TypeError ECONNRESET`) | `tick 20` | `tick 71` | same: `done` present, 90 lines |
| setsid + nohup | client `SIGKILL` | `tick 20` | `tick 71` | same |
| setsid + nohup | TCP drop (client got `ECONNRESET`) | `tick 18` | `tick 69` | same |

Control run, no disconnect: the client received `{"exitCode":0,"stdout":"","stderr":""}` after about 90 s, with the same files.

So `setsid`/`nohup` changes nothing here. The execd command is not tied to the HTTP request.

**What a disconnect does cost.** After a disconnect the client never receives the exit code. A new `run()` call cannot attach to the old command: the command id is sent only in the stream's `init` event, and the factory does not keep it. The outcome has to come from files (a sentinel with the exit code, or `result.json`).

**Not tested.** A real `claude -p` process. The effect of the execd request `timeout` after a disconnect (the 300 s timeout was never reached). `GET /command/status/{id}` and `GET /command/{id}/logs` on a foreground command (no id known).

**Confidence.** High for "the process survives" (4 of 4 variants, plus the control, each N=1; the result is the same in all and consistent with the execd source reading in `durability_options.md`). Medium for "the same holds for Claude Code": it is an ordinary child process of `sh -c`, but it was not run.

**What it means.**
- **(a)** The premise holds. Adopting the sandbox after an orchestrator restart can find the agent still running or finished. The design must read the outcome from a file, not from the stream, and must record something per step that tells "finished" from "still running" (for example an exit-code sentinel next to `result.json`).
- **(b)** A hard crash no longer forces a snapshot to save the work, if the container survives. Snapshots stay the answer for planned restarts and for a lost container.
- **(c)** Not needed for a restart alone.

---

## Q2. Does a second exec, upload and download work next to a running foreground command?

**Answer: yes.** Every call succeeded while the first command ran, and the first command was not affected.

**Evidence** (`q2.ts`; times are from the start of the first command):

```
first:  run(sid, "cd /workspace && sh -c 'i=0; while [ $i -lt 40 ]; do echo tick $i; ...; sleep 1; done; touch /tmp/done1' > out.txt 2> err.txt")
 8.2s  second run  (echo; tail out.txt; ls /tmp/done1)   OK  231 ms   -> "second-exec | tick 8 | ls: cannot access '/tmp/done1'"
 8.3s  upload      /workspace/uploaded.txt               OK   72 ms
 8.3s  download    uploaded.txt                          OK   23 ms   (18 bytes)
 8.4s  download    out.txt (still being written)         OK   21 ms   (63 bytes, last line "tick 8")
 8.4s  download    missing file                          null (the client's 404 path)
 8.6s  second run  cat uploaded.txt                      OK  226 ms   -> "hello from upload"
       a second LONG foreground run ("sleep 12; echo ...") in parallel: finished at 20.8 s, exitCode 0
40.3s  FIRST finished {"exitCode":0,"stdout":"","stderr":""}
final: out.txt has 40 lines, contiguous (cmp with seq 0..39 equal), /tmp/done1 present
```

The first command finished at 40.3 s, the expected time. Its exit code was 0, and `out.txt` had no gap. The second exec saw the first command's partly written file.

**Confidence.** High (N=1, no errors, no timing effect on the first command).

**What it means.**
- **(a)** After an adopt, a poller can read files while the agent runs.
- **(c)** A periodic checkpoint exec (copy the session file, make a bundle) can run next to Claude. Not tested: a heavy exec (a large `git bundle`) competing for CPU and disk with a real Claude run.

---

## Q4. Snapshot of a live container while a process writes a file

**Answer: partial.** A snapshot never lost or reordered lines. It can leave a half-written last line, but only when the writer writes one logical line in two or more `write()` calls.

**How the server takes it.** `docker events` on the source container (own container, read-only) showed, for every snapshot, `pause` then `commit` then `unpause`. Pause to unpause took about 0.9 to 1.5 s for the small sandbox. The snapshot call itself returned in 2.0 to 2.1 s (4.1 s once, the first). The container is frozen (cgroup freezer), so a writer cannot be stopped inside a single `write()`.

**Evidence.** A Node writer in the sandbox appends one numbered line every 100 ms. Each snapshot was restored into a new sandbox and checked with `check.js` (every complete line must match `^<n> x{100} END$`, numbers must be consecutive).

| Writer | Snapshot taken | Trials | Restored file |
|---|---|---|---|
| `w1`: whole line in one `write()` | while running | 5 | 5 of 5: all lines complete, 0 gaps, no partial last line. Line counts 32, 110, 175, 239, 304, each inside the range seen in the source just before and after the call |
| `w2`: line body, then `END\n` 50 ms later (two writes) | while running | 8 (final run) | 5 of 8 clean. **3 of 8 ended with a partial last line** (`"31 xxxxxxxxx"..` 103 bytes, no newline; same at 405 and 491). 0 gaps and 0 bad complete lines in all 8 |
| `w1` | writer killed with `SIGTERM` first | 1 | 24 complete lines, nothing partial, 0 gaps |

An earlier w2 run was cut short by an unrelated failure (see "Other observations"). It had 2 partial last lines in 3 trials before it stopped, which matches the 3 of 8 above. Its logs were not kept.

In every restored sandbox the writer process was gone (`writer_running:false`), as ADR 0002 says.

**Not tested.** What Claude Code writes to its session JSONL: whether one transcript line is one `write()`. Whether `claude --continue` accepts a transcript that ends with a partial line (open question 3 in `durability_options.md`; it needs a real Claude run and a secret). A heavy-write case (many MB per second).

**Confidence.** High for "no lost or reordered earlier lines" (13 live trials, 0 gaps). High for "a split write can be torn". Unknown for Claude's own file.

**What it means.**
- **(b)** A snapshot of a running sandbox is a consistent prefix of the files at the pause moment. Stopping the writer first is not needed for whole-line appends, and it avoids the tear for split writes. Because Claude's write pattern is unknown, the safe path is: interrupt Claude, then snapshot. The cost is losing the model turn in flight. The alternative is to snapshot live and make the resume step drop a trailing partial line from the session file before `--continue`.
- **(a)** and **(c)** are not affected. (c) copies the file with a normal read, which can also catch a partial last line, so a restore step should trim it.

---

## Q5. Snapshot disk size

**Answer: partial.** An unchanged sandbox costs almost nothing. Changed data costs about **twice its size** on this host, and deleting a snapshot through the API frees the disk.

**Evidence.** Snapshots are local Docker images named `opensandbox-snapshots:<snapshot-id>`. Host disk was measured as `df -B1 --output=used /var/lib/docker` before and after each step (`q5b.ts`). The host also runs the live factory, so treat figures as ±100 MB; drift over 4 s idle was 0 MB in the runs below, and one of three runs showed a spurious 100 to 500 MB swing that I discarded.

| Case | `docker images` SIZE | `docker image inspect` Size | Host disk delta | Snapshot time |
|---|---|---|---|---|
| (i) nothing changed | 326 MB (base image: 329 MB) | 79.9 MB | **about 0 MB** (no growth above noise) | 2.1 s |
| (ii) +500 MB random file (`head -c 524288000 /dev/urandom`) | 1.38 GB | 604 MB | **+1049 MB** (about 2.0x the file), on top of the live sandbox's own 524 MB write layer (`docker ps -s`: 524 MB) | **24.2 s** |
| (iii) a second snapshot of the same sandbox, no change after (ii) | 1.38 GB | 604 MB | **+27 MB** (it shares the 500 MB layer with (ii)) | 24.2 s |

`docker system df -v` for (ii) and (iii) listed the same 770.7 MB as SHARED and 604.3 MB as UNIQUE for each. The 2x comes from the containerd image store, which keeps the layer once as a blob and once unpacked. I did not read the store (no root); this is an inference from the two measurements.

**Does deleting the snapshot free the space? Yes.** `DELETE /snapshots/{id}` removed the image (`docker image inspect` then says no such image) in every run.

| Delete | Host disk change |
|---|---|
| snapshot (iii), which shares layers with (ii) | about 0 MB |
| then snapshot (ii) | **-1049 MB** |
| the source sandbox (500 MB written) | -561 MB |
| net after everything is deleted | +27 MB (noise) |

So a shared layer is freed only when the last snapshot that uses it is deleted. The server removes the image with `images.remove` and does not prune.

**Survives a host restart: not tested.** I did not restart Docker or the host (the live factory runs on it). Source and docs only (labelled as such): the snapshot is a normal Docker image in the daemon's store, so it lasts as long as that store does. The server's `snapshot_runtime.py` (read inside my own server container) has an `inspect_snapshot` that reports "Recovered snapshot image after server restart" (reason `snapshot_recovery_ready`) and `snapshot_recovery_missing_image` when the image is gone. That covers an OpenSandbox server restart. A daemon or host restart is **not tested**.

**Confidence.** High for the 500 MB case (the delta repeated: +1049 MB on snapshot, -1049 MB on delete, and an earlier run gave the same 1.05 GB). Medium for case (i): the host delta was below the noise floor, and the Docker-reported unique size is 80 MB.

**What it means.**
- **(b)** Budget about 2x the size of the changes since the base image, plus time of about 24 s per 500 MB, with the container paused for part of it (the pause length for the 500 MB case was not measured). A checkout with gigabytes of dependencies makes a snapshot a few GB and minutes. Snapshots of one sandbox in a row share layers, so a second one is cheap. Delete them when the step ends, as ADR 0002 does for waits.
- **(c)** Does not use snapshots, so it is not affected.
- **(a)** No snapshot disk cost, but the sandbox keeps its own write layer until it is deleted.

---

## Other observations (not asked, they affect the design)

1. **One Docker host, many servers, one view.** My server's `GET /sandboxes` listed the live factory's sandbox (metadata `factory-run: run-20261130-...`), not only mine. With the Docker runtime the server finds sandboxes by container label. So a second OpenSandbox server on the host can list, and could delete, every other server's sandboxes. I deleted only ids I had created, filtering on my own metadata.
2. **Concurrent creates can collide on a port.** Two of my test scripts ran at the same time, and one restore failed with HTTP 500 `DOCKER::SANDBOX_START_FAILED` "Egress sidecar container failed to start". The server log said `Bind for 172.17.0.1:43359 failed: port is already allocated`. The live and staging servers on this host both use `port_range 40000-41000` in `deploy/opensandbox.toml`. Whether they collide was not tested.
3. **`pkill`, `pgrep` and `ps` are not in `node:22-bookworm-slim`.** Option (b) in `durability_options.md` suggests `pkill` through a second command to interrupt Claude. In this image that needs `/proc` scanning, a pid file, or the factory tools bundle (not mounted in this test).
4. A command whose own `sh -c` text matches a `/proc` scan can stop itself. My first "stop the writer" attempt did this and hung until the command timeout. Use a pid file.

---

## Summary table

| Question | Answer | Option (a) | Option (b) | Option (c) |
|---|---|---|---|---|
| 1 Disconnect survival | **Yes**, 4 of 4 variants; `setsid` irrelevant | Premise holds; read outcome from files | Hard crash does not force a snapshot | Not needed for a restart |
| 2 Second exec / file I/O | **Yes**, nothing blocked or changed | Poll files while it runs | n/a | A checkpoint exec can run alongside |
| 4 Live snapshot torn? | **Partial**: no lost lines; partial last line only for multi-write lines (3 of 8) | n/a | Snapshot live is a consistent prefix; trim a trailing partial line or stop Claude first | Same trim on copied files |
| 5 Snapshot size | **Partial**: about 0 if unchanged; about 2x changed data; delete frees it; host restart **not tested** | No snapshot cost | Budget GBs and minutes; delete after resume | Not affected |

## Cleanup

Removed, each by exact name or id:
- Container `spikea-opensandbox` and network `spikea_default` (`docker compose -p spikea down`).
- Every sandbox and egress sidecar I created (ids deleted through my server's API, filtered on `metadata.spike == "a"`): `8f66591c`, `8f5f28f8`, `4c3f1f38`, `3d2f45ab`, `a1e67533`, `a39dca08`, `d6199ff8`, `2fc55843`, `a6a5b21f`, `57a454eb`, `114ef437`, `cf595e3b`, `658ed215`, `48c27587` and the restored sandboxes of Q4. `docker ps -a` shows no container with my names.
- All snapshots I made (API `DELETE /snapshots/{id}`); no `opensandbox-snapshots:*` image is left. The per-sandbox `opensandbox-runtime-*` volumes were removed by the server.

**Left behind (needs a person):**
- Volume `spikea_opensandbox-data` (my server's sqlite store, small). A hook in this environment blocks volume deletion, so I did not use `docker compose down -v`. Remove it with `docker volume rm spikea_opensandbox-data`.
- Image `opensandbox/execd:release-1.2.0` (`c75836c46ef4`). It was not on the host before my first sandbox, so my server pulled it. It is the same image the live server needs for new sandboxes, so I did not remove it.
- `/tmp/spike-a/` (scripts and logs).

Not touched: every `factory-*`, `factory-staging-*`, `sandbox-*`/`sandbox-egress-*` of the live factory (one, `sandbox-6bf74a87-...`, was running at the end), and `cairn-*`. Only read-only `docker ps`, `docker images`, `docker system df`, `docker info` and `df` were run against them. No repo file was changed except this note.
