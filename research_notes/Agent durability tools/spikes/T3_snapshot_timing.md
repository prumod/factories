# T3: pause, snapshot, restore and snapshot-delete time on a sandbox that holds this repository

Run date: 2026-11-30. OpenSandbox `release-1.2.0`, private stack (compose project `spike1`, port 18091), Docker 29.1.3 with the containerd image store, image `node:22-bookworm-slim`, 1 CPU and 2 GiB sandboxes. The client is the repo's own `opensandbox.ts` (`snapshot`, `restore`, `deleteSnapshot`).

**Answer:** With only the repository (5.4 MB, 452 files) a snapshot takes a median 4.1 s with the container paused 1.6 s, a restore 4.3 s, a delete 0.06 s. With 1 GB of `node_modules` in the sandbox (69,576 files) the snapshot takes a median **94.5 s and the container is paused for 91 s** (almost the whole call), a restore 4.5 s, a delete 1.4 s, and the snapshot uses about 1.4 GB of host disk, all of which comes back on delete.

## Evidence

What was in the sandbox (copied in through the file API, then extracted):

| Case | Content | Size | Files | `docker ps -s` of the container |
|---|---|---|---|---|
| light | `git archive HEAD` of this worktree (the tracked files) | 5.4 MB | 452 | 5.67 MB (virtual 252 MB) |
| heavy | light plus a copy of `node_modules` from the main checkout `/mnt/nvme/repos/factory` | 1022 MB | 69,576 | 1.07 GB (virtual 1.32 GB) |

This worktree has no `node_modules`. The 1 GB tree is the main checkout's, used as a stand-in for a sandbox in which the agent ran `bun install`. Whether the factory's sandbox holds one depends on what the agent does; it is not installed by the engine (no install command in `apps/backend/src`). Nothing was left out (under the 3 GB limit).

Method (`/tmp/spike-3/t3.ts`): for each case, 3 trials on the same source sandbox. Per trial: `snapshot()` timed by the client; `docker events` on the sandbox's own container for the `pause` and `unpause` timestamps (nanoseconds); host disk by `df` (`/var/lib/docker` used bytes, 5 s settle) before the snapshot, after it, after a restore, and after the snapshot delete; `restore()` timed until Running, then a file count in the restored sandbox; `deleteSnapshot()` timed; then a check that the image is gone.

Per-trial results (`/tmp/spike-3/t3_light.log`, `t3_heavy.log`):

| Case | Trial | snapshot ms | paused ms | restore ms | delete ms | disk after snapshot MB | disk freed on delete MB | image gone | files restored |
|---|---|---|---|---|---|---|---|---|---|
| light | 1 | 4082 | 1622 | 4311 | 80 | -32 | 41 | yes | 452 |
| light | 2 | 4119 | 1570 | 2460 | 58 | 38 | 57 | yes | 452 |
| light | 3 | 4124 | 1678 | 4464 | 57 | 55 | -8 | yes | 452 |
| heavy | 1 | 94478 | 90504 | 4478 | 1488 | 1373 | 1397 | yes | 69576 |
| heavy | 2 | 94477 | 91039 | 2358 | 1422 | 1411 | 1359 | yes | 69576 |
| heavy | 3 | 96428 | 94000 | 4765 | 1437 | 1147 | 1370 | yes | 69576 |

Medians:

| Case | snapshot | container paused | restore | snapshot delete | snapshot disk | freed by delete |
|---|---|---|---|---|---|---|
| light | 4.1 s | 1.6 s | 4.3 s | 0.06 s | about 40 MB (inside the noise) | about 40 MB (inside the noise) |
| heavy | 94.5 s | 91.0 s | 4.5 s | 1.4 s | 1373 MB | 1370 MB |

Reading the numbers:
- **Pause is almost the whole snapshot.** The server pauses the container for the `docker commit` (spike A saw `pause`, `commit`, `unpause`). In the heavy case the sandbox is frozen for 91 s of the 94.5 s. A live agent in it makes no progress and its open connections to the model sit idle for that time (not tested what the model API does with it).
- **Cost follows the changed data and the file count.** Spike A: 500 MB in one file took 24 s. Here 1 GB in 69,576 files took 94 s. So many small files cost more per byte.
- **Disk:** about 1.3x the changed data here (1.37 GB for 1.02 GB). Spike A saw about 2x for incompressible random data. Deleting the snapshot frees it (3 of 3 heavy trials, image gone, host disk back within noise). The restored sandbox adds almost nothing (about 5 to 65 MB): it sits on the snapshot image.
- Host disk numbers have about ±100 MB of noise because the live factory shares the disk. The light-case disk figures (-32 to 55 MB) are inside that noise and show only "about nothing". The image size column from `docker images` was 333 MB (light) and 1.66 GB (heavy); that includes the 329 MB base.

## Confidence

Medium-high. N=3 per case with a tight spread (heavy snapshot 94.5, 94.5, 96.4 s; paused 90.5, 91.0, 94.0 s). One host, one image. Not tested: a sandbox with a running Claude (its memory and open streams), a real checkout produced by the factory's own clone (the contents above are a stand-in), the effect of a pause of 90 s on a live model stream or on the execd request timeout, a larger sandbox, a snapshot taken while the host is under load.

## Effect on options (a), (b), (c)

- **(a) re-attach:** no snapshot, no pause. Unaffected. This is the cheapest path.
- **(b) snapshot at interruption, then `claude --continue`:** fits a 10 s `stop_grace_period` only for a sandbox with just the repository (4.1 s). It does not fit when the sandbox holds a large dependency tree (94.5 s; even a 90 s grace period is too short). A snapshot taken on SIGTERM is therefore only safe if the code first measures the write layer (for example `docker ps -s`, or `du` in the sandbox) and skips the snapshot above a limit. During the pause the agent loses wall time, which counts against the step timeout. Delete the snapshot when the step ends.
- **(c) periodic checkpoints:** copying the session file and a small bundle costs a read, not a pause, so it is unaffected. Periodic whole-sandbox snapshots are not viable for a heavy sandbox (91 s freeze each).
- **Deploy drain:** a drain that waits for running steps avoids all of this, because no step is interrupted.

## Rerun:

`/tmp/spike-3/rerun.sh` (needs the `spike1` stack; starts it if down and builds the two tar files if missing; `DOWN=1` stops the stack after). It prints one `SUMMARY light` and one `SUMMARY heavy` line. Pass rule: both lines are printed, both say `all gone=true`, and every trial line has `restoredFiles` equal to the source count (452 light, 69576 heavy). Takes about 8 minutes. Timings are the result, not part of the pass rule.
