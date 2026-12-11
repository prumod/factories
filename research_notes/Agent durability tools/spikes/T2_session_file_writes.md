# T2: how `claude -p` writes its session .jsonl

Run date 2026-11-30. Claude Code 2.1.332. Model `claude-haiku-5-5`, effort low, hooks off (`--settings '{"disableAllHooks":true}'`), no MCP servers (`--strict-mcp-config`). Work dir `/tmp/spike-2/work` (host, not a sandbox). Raw logs and scripts: `/tmp/spike-2/`.

## Answer:

Claude writes in batches, not one write per line: in 3 traced runs 0 of 90 lines were split across writes (9 lines alone in a write, 81 inside a multi-line write), but a SIGKILL that lands inside a write could still leave a partial last line (not tested on Claude).

## Evidence

**Tools.** `claude --version` → `2.1.332 (Claude Code)`. `strace -V` → 6.19. `strace -f` worked (`ptrace_scope` = 1), so the polling fallback was used only for run 4 as a cross-check.

**Runs (4 of the 5 allowed; 1 unused).**
- Runs 1–3 (traced), `/tmp/spike-2/run.sh N`:
  `strace -f -ttt -s 262144 -e trace=write,writev,pwrite64,pwritev,openat,fsync,close -o strace.N.txt -- claude -p --session-id <uuid> --model claude-haiku-5-5 --effort low --max-turns 6 --output-format stream-json --verbose --settings '{"disableAllHooks":true}' --strict-mcp-config --tools Bash,Read --allowedTools Bash,Read -- "<prompt>" </dev/null`
  Prompt: run `ls -la` with Bash, read `notes.txt` with Read, reply in one line. Each run exited 0 with one `result` event (subtype `success`, `is_error` false).
- Run 4 (untraced cross-check), `/tmp/spike-2/poll.py 4`: same flags; the session file was polled about every 1 ms.
- Deviations from the brief: the strace filter adds `close` (needed to follow fd lifetimes) and `pwritev`; `--session-id` is fixed so the path is known; `Read` is allowed because the prompt uses it.
- Analyzer bug, fixed before the final counts: strace pads some return values (`close(18)     = 0`), which my first regex missed. The counts did not change after the fix.

**How the file is written.** Run 1 event list (`session_events.py`), same in runs 2 and 3: 12 successful opens of the session file, 10 in write mode (`O_WRONLY|O_CREAT|O_APPEND` or `O_RDWR|O_APPEND`) and 2 read-only. Each write-mode open is followed by exactly one `write()` and then one `close()`. No `writev`, `pwrite64` or `fsync` touched the file. Excerpt, run 1 first write (trimmed):

```
openat(AT_FDCWD, "~/.claude/projects/-tmp-spike-2-work/8fe69f59-….jsonl", O_WRONLY|O_CREAT|O_APPEND|O_LARGEFILE|O_CLOEXEC, 0600) = 18
write(18, "{\"type\":\"queue-operation\",\"operation\":\"enqueue\",…", 25504) = 25504
close(18)     = 0
write(4, "\1\0\0\0\0\0\0\0", 8) = 8
```

The 8-byte `write(4, …)` is probably a libuv wake-up (inference, not checked).

**Per write, run 1** (`analyze.py strace.1.txt --verbose`). Every write returned its full length, and each starts and ends on a line boundary.

| # | bytes | lines | line kinds in the write |
|---|---|---|---|
| 1 | 25504 | 11 | queue-operation, queue-operation, user, attachment, attachment, atis-latch, attachment, attachment, attachment, attachment, attachment |
| 2 | 23012 | 4 | api-request-shape, api-request-blob, api-request-blob, api-request |
| 3 | 426 | 2 | last-prompt, atis-latch |
| 4 | 126 | 1 | ai-title |
| 5 | 4426 | 4 | tools-used, assistant[tool_use], assistant[tool_use], user[tool_result] |
| 6 | 17678 | 2 | user[tool_result], attachment |
| 7 | 1865 | 2 | api-request-blob, api-request |
| 8 | 4013 | 2 | assistant[thinking], assistant[text] |
| 9 | 343 | 1 | last-prompt |
| 10 | 583 | 1 | cost-state |

The file holds more than conversation lines: queue, attachment and API-request records are in it too.

**Counts.**

| Run | Method | Writes | Lines | Lines alone in a write | Lines in a multi-line write | Lines split | Writes ending mid-line | Rebuilt from writes = file on disk |
|---|---|---|---|---|---|---|---|---|
| 1 | strace | 10 | 30 | 3 | 27 | 0 | 0 | yes, 77,976 B |
| 2 | strace | 10 | 30 | 3 | 27 | 0 | 0 | yes, 78,005 B |
| 3 | strace | 10 | 30 | 3 | 27 | 0 | 0 | yes, 77,991 B |
| 4 | poll, no strace | 7 growth steps seen | 30 | n/a | n/a | n/a | 0 steps end mid-line | file 77,933 B |

Runs 1–3 together: 90 lines, 9 alone, 81 in multi-line writes, 0 split. 30 writes: 9 single-line, 21 multi-line, 0 partial. No short returns, no write errors. Every complete line is valid JSON; no run ended with a torn line. Run 4's first poll step (25,504 B, 11 lines) matches run 1's first write exactly.

**Method checks.** In all 3 traced runs, the bytes that each `write()` returned, in log order, rebuild the session file exactly. So no write was missed or matched to the wrong fd.

**Kill stand-in, not Claude** (`kill_test.py 200`). A child appends 400 lines of 25,022 B with `os.write` on an `O_APPEND` file in `/tmp` (tmpfs). The parent sends SIGKILL 0–3 ms after the first write. Result of 200 trials: empty 0, whole chunks 50, torn 150 (the partial chunk held 748 to 24,996 B). So a SIGKILL can leave a partial write on this host. The child is inside `write()` almost all the time, which overstates the rate for Claude. The 50 whole-chunk results include kills after the child had already finished.

**Exposure estimate for Claude** (`exposure.py strace.1.txt … strace.3.txt`). For each session write, the gap from its entry to the next syscall entry of the same thread: median 0.12–0.18 ms, max 0.60 ms, sum 1.7–2.5 ms per run. That is 0.02–0.03% of the roughly 9 s traced run. strace inflates this, so it is an upper bound. It is not a kill measurement.

**Timing, run 4 (no strace).** Growth steps at 838, 840, 1514, 2224, 2532, 3548 and 3571 ms after launch; the run took about 3.6 s. The poller merges writes that land between polls, so steps are not write calls. Every step ended on a newline.

**Stderr.** Each run wrote one warning line about claude.ai connectors (text not copied). Exit 0 in every run.

**Not done.** No kill of Claude during a write. No other model, prompt or longer session. No sandbox filesystem. No Docker. The session files were not purged: `~/.claude/projects/-tmp-spike-2-work/` still holds the 4 `.jsonl` files from runs 1–4. Copies are in `/tmp/spike-2/transcripts/`. The brief bars edits under `~/.claude`.

## Confidence

- **High:** on Claude Code 2.1.332 with this model and prompt, Claude writes whole lines in batches, one `write()` per batch. Evidence: 3 traced runs (90 lines, rebuilt bytes = file) and 1 untraced run with the same batch sizes.
- **Medium:** that this holds for other models, longer sessions and other prompts. n = 4 runs, one model, sessions of 3–9 s.
- **Low, not measured:** how often a real kill tears a batch in Claude. The write window is at most 0.03% of run time (strace-inflated), so a random kill rarely lands in a write. Not tested by killing Claude.
- **Unverified:** whether the sandbox filesystem tears like tmpfs; whether pausing a sandbox lets an in-progress write finish.
- **Inference, not checked:** the batches come from Node's libuv thread pool, and lines still in Claude's memory are lost on a kill.

## Effect on options (a), (b), (c)

Facts used:
1. Claude appends 1 to 11 lines per `write()`, about 10 batches per run.
2. A kill inside a batch's `write()` leaves a torn line. The complete lines before the tear survive; the lines after it in that batch are lost. The largest batch is the first (25,504 B, 11 lines, including a user line). This is inferred from the stand-in test, not from killing Claude.
3. Lines not yet written are lost on any kill, with no torn line. In run 4 the gaps between batches were up to about 1 s; longer model calls may widen this (unverified).
4. Spike B: `--continue` and `--resume` both accept a torn line and resume with the same session id. The torn assistant line is dropped silently. The interrupted tool call's outcome is unknown.

**(a) Keep the sandbox and re-attach.** A torn line needs a kill inside one of about 10 batch writes per run, so it is rare. If it happens, re-attach still resumes (spike B) and loses the cut line plus the rest of that batch. Lines not yet written are lost in any case. No change to the plan: keep the resume prompt that says the last tool call is unverified, and do not repair the file before resuming.

**(b) Snapshot at interruption, then `claude --continue`.** The same as (a) for the file. A snapshot taken between batches holds whole lines. One taken during a batch write holds a torn line, which still resumes. Whether pausing the sandbox lets an in-progress write finish is unverified (T3 measures pause and snapshot). The snapshot cannot recover lines that were not yet written.

**(c) Periodic copy of the session file as a checkpoint.** A copy is a read. It can catch a batch mid-write, at the same rare rate as a kill. A copy that ends mid-line still resumes (spike B). My pick: copy only up to the last newline. This costs nothing and keeps checkpoints free of torn lines, though resume does not require it. The loss window is the copy interval plus unwritten lines. Batches come in bursts, so an interval of a few seconds catches most of them.

Across all three: the loss of unwritten lines matters more than torn lines. Torn lines are tolerated, but the lines in memory are lost whatever the option.

## Rerun:

- Script: `/tmp/spike-2/rerun_T2.sh`
  - `/tmp/spike-2/rerun_T2.sh offline` re-analyzes the saved logs `strace.1.txt` to `strace.3.txt`. No Claude call. **Pass:** exit 0, and each log prints `RESULT: PASS`. The counts are on the `RESULT: lines whole=W split=S batched=B` line. I ran it: exit 0, `lines whole=3 split=0 batched=27` for each log.
  - `/tmp/spike-2/rerun_T2.sh N` makes one new traced Haiku run and analyzes it, with the same pass rule. Use an unused N (1 to 4 are taken, and reusing one overwrites its log). Not run by me; unverified until someone runs it.
- Cross-check without strace: `python3 /tmp/spike-2/poll.py N` (one Haiku run, unused N). Read `steps_ending_mid_line` in the JSON summary. It was 0 in run 4.
- Host stand-in: `python3 /tmp/spike-2/kill_test.py 200` prints the counts. It has no pass/fail; the counts are the result.
