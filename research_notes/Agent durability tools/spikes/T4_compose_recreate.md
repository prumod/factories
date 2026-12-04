# T4: how long compose gives a container after SIGTERM, and whether the app gets SIGTERM

Answer: Compose and Docker waited the full `stop_grace_period` before SIGKILL for `stop`, `up --force-recreate` and `down` (measured 10.0 s by default, 90.1 s with 90 s), and the app got SIGTERM only when it was an exec-form child of the init or PID 1 with a listener; a Node app with no SIGTERM listener (as the factory has today) exits about 0.3 s after `stop`.

## Evidence

Host, read 2026-11-30: Docker Engine client and server 29.1.3; Docker Compose v5.3.1; init binary `docker-init` (`/usr/bin/docker-init`); runtime runc; cgroup driver systemd. Base image `node:22-bookworm-slim` (ID `be979e5523c7`), already on the host, run with `pull_policy: never`.

Scope: compose project `spike4` only. No container, volume or network outside `spike4` was touched.

Files (scratch, not in the repo): `/tmp/spike-4/compose.yml`, `/tmp/spike-4/app/guard.js`, `/tmp/spike-4/run.sh`, `/tmp/spike-4/diag.sh`, outputs in `/tmp/spike-4/out/`.

Compose file (trimmed; the full file has 10 services):

```yaml
x-common: &common
  image: node:22-bookworm-slim
  pull_policy: never
  restart: "no"
  volumes:
    - /tmp/spike-4/app:/app:ro
    - /tmp/spike-4/out:/out
services:
  d3-exec-init:                    # default grace; closest to the factory (init as PID 1, node as its child, exec form)
    <<: *common
    init: true
    environment: { SVC: d3-exec-init, MODE: never }
    command: ["node", "/app/guard.js"]
  g90-exec-init-never:
    <<: *common
    init: true
    stop_grace_period: 90s
    environment: { SVC: g90-exec-init-never, MODE: never }
    command: ["node", "/app/guard.js"]
```

Other services: `d1-exec-noinit` (exec form, no init, node is PID 1); `d2-shell-noinit` and `d4-shell-init` (`["sh","-c","node /app/guard.js"]`, with and without init); `d5-exec-init-nohandler` (no SIGTERM listener, like the factory today); `d6-exec-init-exit5` (listener exits 0 five seconds after SIGTERM); `p1-sleep-noinit` and `p1i-sleep-init` (`sleep 100000` as the command, with and without init); `g90-exec-init-exit5` (90 s grace). `docker compose config` shows the 90 s services as `grace=1m30s`.

App (`guard.js`): logs `START` with its PID, PPID, parent command and PID-1 command read from `/proc`; installs a SIGTERM listener that logs `SIGTERM ms=<Date.now()>` (mode `never` keeps running, mode `exit5` exits 0 after 5 s, mode `nohandler` installs no listener); then logs `READY` and keeps the event loop alive.

Commands, per case (project `spike4` only): `docker compose -p spike4 -f /tmp/spike-4/compose.yml --project-directory /tmp/spike-4 up -d <svc>`; wait for `READY` in the app log; then one of `stop <svc>`, `up -d --force-recreate <svc>`, or `down`; then `down -v -t 0 --remove-orphans` to clean up. Timing: `date +%s%3N` before each operation; Docker's own times from `docker events --filter label=com.docker.compose.project=spike4` (`kill` with `signal` 15 and 9, `die` with `exitCode`); the app's times from its own log, on the same host clock.

Full run: `bash /tmp/spike-4/run.sh` (output `out/results.tsv`, events `out/events.txt`). Rerun of one case: `ONLY='^g90-never-down$' bash /tmp/spike-4/run.sh` (output `out/results-only.tsv`). Both printed `RESULT: PASS` and no leftovers.

Results. Times are seconds after the operation starts. "Docker SIGTERM" is Docker's `kill` event with signal 15. "Docker SIGKILL" is the `kill` event with signal 9 ("none" when the container exited first). "Exit" is the container's exit code (137 = SIGKILL, 143 = killed by SIGTERM, 0 = clean exit).

Default grace (10 s):

| Case | Operation | Docker SIGTERM | App got SIGTERM | Docker SIGKILL | Container exited | Exit | Command returned |
|---|---|---|---|---|---|---|---|
| d3 exec + init, listener never exits | stop | 0.174 | yes (0.173) | 10.188 | 10.338 | 137 | 10.348 |
| d3 | up --force-recreate | 0.423 | yes (0.422) | 10.477 | 10.598 | 137 | 10.844 |
| d3 | down | 0.128 | yes (0.127) | 10.174 | 10.344 | 137 | 10.593 |
| d1 exec, no init (node is PID 1, listener) | stop | 0.138 | yes, PID 1 (0.137) | 10.153 | 10.278 | 137 | 10.291 |
| d2 shell form, no init (sh is PID 1, node its child) | stop | 0.168 | no (PID 1 sh ignores it) | 10.212 | 10.370 | 137 | 10.380 |
| d4 shell form + init | stop | 0.163 | no (node got none; sh exited by SIGTERM, inferred from exit 143) | none | 0.294 | 143 | 0.304 |
| d5 exec + init, no listener (factory today) | stop | 0.168 | no listener; default action | none | 0.303 | 143 | 0.314 |
| d5 | up --force-recreate | 0.327 | no listener; default action | none | 0.449 | 143 | 0.686 |
| d5 | down | 0.125 | no listener; default action | none | 0.242 | 143 | 0.427 |
| d6 exec + init, listener exits after 5 s | stop | 0.125 | yes (0.124) | none | 5.247 | 0 | 5.260 |
| p1 `sleep` as PID 1, no init | stop | 0.175 | no (PID 1 ignores SIGTERM) | 10.218 | 10.409 | 137 | 10.420 |
| p1i `sleep` with init | stop | 0.172 | yes, forwarded; sleep killed | none | 0.314 | 143 | 0.327 |

90 s grace:

| Case | Operation | Docker SIGTERM | App got SIGTERM | Docker SIGKILL | Container exited | Exit | Command returned |
|---|---|---|---|---|---|---|---|
| g90 exec + init, listener never exits | stop | 0.130 | yes (0.129) | 90.205 | 90.325 | 137 | 90.335 |
| g90 | up --force-recreate | 0.208 | yes (0.207) | 90.268 | 90.482 | 137 | 90.745 |
| g90 | down (rerun, see anomaly) | 0.132 | yes (0.131) | 90.213 | 90.334 | 137 | 90.511 |
| g90 exec + init, listener exits after 5 s | stop | 0.171 | yes (0.170) | none | 5.358 | 0 | 5.370 |
| g90 | up --force-recreate | 0.394 | yes (0.394) | none | 5.551 | 0 | 5.786 |
| g90 | down | 0.133 | yes (0.132) | none | 5.309 | 0 | 5.568 |

Measured grace (Docker SIGKILL minus Docker SIGTERM): d3 stop 10.014 s; d1 10.015 s; d2 10.044 s; p1 10.043 s; g90 stop 90.075 s; g90 down (rerun) 90.081 s.

Recreate ordering (from `out/events.txt`, full run, g90 never-exit recreate, seconds relative to the old container's SIGTERM): new container created at -0.012; old container SIGKILL at +90.060; old container died at +90.274; new container renamed at +90.307; new container started at +90.527. So compose starts the new container only after the old one has stopped, and the old one stops only after its full grace period.

Anomaly, not explained: in the full run, the `g90-never-down` row showed Docker's SIGTERM 0.586 s before the script's timer started (`sigterm_to_app_s` -0.586). The app's own log agrees (`START` 480.958, `READY` 480.959, `SIGTERM` 481.211, on the same clock), so the SIGTERM really came before that timer. The row's SIGKILL and exit times, relative to the timer, are therefore wrong (89.471 and 89.630). Docker's own SIGKILL is still 90.06 s after that SIGTERM. I reran that one case alone (`ONLY`). The rerun row is normal: timer t0 at 882.714 after `ps_done` at 882.708; SIGTERM 0.132 s after t0; SIGKILL 90.213 s after t0. I did not find the cause. Three runs of `diag.sh` (a `down` on a 10 s service) also showed normal ordering (SIGTERM 133, 202 and 172 ms after t0), but that script's readiness check was broken (it waited the full 30 s each time), so it is weak evidence. The rerun row is used above; the full-run row is kept here for transparency.

Process tree, from the app's `START` lines: in exec form with init, the app's PPID is 1 and its PID-1 command is `/sbin/docker-init -- docker-entrypoint.sh node /app/guard.js`. In the shell form with init (d4), the app's PPID is the `sh` process (PID 7), and that `sh` has PPID 1.

## Confidence

- High: Compose and Docker waited the grace period for `stop`, `up --force-recreate` and `down` (events show SIGKILL 10.0 s and 90.1 s after SIGTERM, for all three operations and both grace values). Measured on this host only (Docker 29.1.3, Compose v5.3.1).
- High: which process gets SIGTERM depends on the process tree. PID 1 with no listener ignores it (p1, d2). `docker-init` forwards it to an exec-form child (d3, p1i). A shell in between loses it for the app (d4).
- High: a Node app with no SIGTERM listener, under `docker-init`, exits with code 143 in 0.24 to 0.45 s after SIGTERM, for all three operations (d5).
- Medium: the factory image uses `/usr/bin/tini` as PID 1, not Docker's `docker-init`. I did not measure with tini. Both forward SIGTERM, so I assume the same result; unverified.
- Unverified or inferred: in d4, node was killed when the init exited (no log line; inferred from exit 143 and the fast exit). The cause of the single full-run anomaly (above). Whether the factory's sandbox containers stop when the factory container stops (not measured here). Compose's string form of `command` (I used list form only). That the final `run.sh` ran end to end after the `ONLY` and timing edits: the full run used the version before those edits (the measurement commands did not change); only the single-case rerun used the final file.

## Effect on options (a), (b), (c)

Option (a), keep the sandbox and re-attach after restart: the stop window does not matter. T4 gives no requirement for (a). Today a stop gives the app about 0.3 s, so (a) must write the sandbox id and command id when they are created, not during the stop.

Option (b), snapshot at interruption, then resume with `claude --continue`: this needs a SIGTERM listener in an exec-form process that is the direct child of `docker-init` (or `tini`), or a PID 1 with a listener. Under the shell form (`sh -c`) the listener never runs (d2, d4). The window is 10.0 s by default and 90.1 s with `stop_grace_period: 90s`. 10 s is enough to pause sandboxes and record ids. T4 does not measure snapshot time; the time for a real checkout (T3) decides whether 90 s is enough. SIGKILL comes at exactly the end of the window, so the handler must finish before then. A hard crash skips the handler.

Option (c), periodic checkpoints: the stop window does not replace checkpoints. SIGKILL at the end of the window and a crash both skip handlers. The checkpoint interval bounds the lost work; the window helps only if it is long enough for the handler to run.

Deploy drain step (wait for running steps before the container is recreated): the measured recreate stops the old container with its grace period, and the new container starts only after the old one has exited (events above). With no listener today, the stop window is about 0.3 s, so running steps are killed at once. A drain step must run before `docker compose up -d`, and it must finish within the grace period, because SIGKILL comes at the end of it. With a 90 s grace, a deploy with a listener that never exits leaves the new container down for about 90 s. A drain step that can outlast the grace period cannot be relied on.

Rerun: `bash /tmp/spike-4/run.sh` (full, about 8 minutes). Pass rule: the script exits 0 and prints `RESULT: PASS` only if every case prints a numeric `op_return_s` and `container_die_s`, has an `app_got_sigterm` value, and no container, volume or network named `spike4*` remains afterwards. One case: `ONLY='<case id regex>' bash /tmp/spike-4/run.sh`, which writes `out/results-only.tsv`. `diag.sh` is a diagnostic, not a pass/fail check.

Cleanup at the end of this run: `spike4` containers 0, volumes 0, networks 0, images 0 (checked). Other spike-named objects on the host that I did not create and did not touch: at the start, `spike1-opensandbox`, `spike1_opensandbox-data`, `spike1_default`; at the end, `spike5-opensandbox`, `spike1_opensandbox-data`, `spike5_opensandbox-data`, `spike5_default`. So a check of `^spike` will not print nothing until their owners remove them. Factory start times, read with `docker inspect` (not changed by this spike): `factory-factory-1` `2026-11-30T14:16:07.792767016Z`; `factory-staging-factory-1` `2026-11-30T13:56:46.91515974Z`.
