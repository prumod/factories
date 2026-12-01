# Spike B: Claude Code session resume (open questions 3 and 12)

Run date: 2026-11-30. Installed version: `claude --version` → `2.1.332 (Claude Code)`. Model for every run: `claude-haiku-5-5`, `--effort low`.
Related: [`durability_options.md`](../durability_options.md) (open questions 3 and 12; options (a), (b), (c)), [`claude.ts`](../../../apps/backend/src/claude.ts), [ADR 0002](../../../docs/adr/0002-waits-snapshot-the-sandbox.md).

**Tags.** (observed) = I ran it and read the output. (docs) = read on code.claude.com, not tested. (untested) = no evidence either way.

**Scope limits.** All runs were on the host, not in an OpenSandbox sandbox. Each cell below is one run (n=1) on a small model. Evidence files: `/tmp/spike-b/` (scripts, outputs) and `/tmp/spike-b/transcripts/<case>/*.jsonl` (copies of the session files; the originals were purged, see Cleanup).

---

## Question 3. Torn or unfinished session files

**Answer.** `claude -p --continue` and `claude -p --resume <id>` both resumed every damaged file I made, with exit 0, the same `session_id`, and no error. Nothing crashed. What can be lost: a torn **assistant** line is dropped silently, and a tool call that was in flight is marked "outcome unknown". The unique fact planted in turn 1 (`PELICAN-7`) was recalled in every case.

### Method
- Scratch cwd per case under `/tmp/spike-b/` (so the session file is `~/.claude/projects/-tmp-spike-b-<case>/<session-id>.jsonl`). Fixed `--session-id` per case.
- Common flags ([`/tmp/spike-b/run.sh`](/tmp/spike-b/run.sh)):
  `claude -p <args> --model claude-haiku-5-5 --effort low --max-turns 6 --output-format stream-json --verbose --include-hook-events --strict-mcp-config --settings '{"disableAllHooks":true}' --tools Bash --allowedTools Bash </dev/null`
  (`--strict-mcp-config` was added after the first 15 runs; see Cleanup.)
- Turn 1 in cases `ia`/`ib` also asks the model to invent a made-up word (its reply `OK <word>` exists only in the assistant line). That makes a dropped assistant line visible.
- Damage was done with [`/tmp/spike-b/dmg.py`](/tmp/spike-b/dmg.py). For cases with two resume forms, I saved the damaged file, ran `--continue`, restored the saved copy, then ran `--resume <id>`, so both started from identical bytes.
- Resume question (cases ia/ib): "What codeword did I tell you in my first message, and what made-up secret word did you reply with? … If you do not know, say so."

### Results

| Case | Damage (exact) | `--continue` | `--resume <id>` | What the model said it remembers |
|---|---|---|---|---|
| base (control) | none | OK, `PELICAN-7` | OK, `PELICAN-7` | codeword correct |
| **(i-a)** last line cut | last line was a `cost-state` metadata line; cut 6 bytes off its end, no final newline | OK, exit 0 | not run | "The codeword was PELICAN-7, and my secret word was Zorblafen." Nothing lost. |
| **(i-b)** last assistant line cut | removed the 5 metadata lines after the last `assistant` line, then cut 12 bytes off that line (made-up word was `Brimvaxet`) | OK, exit 0 | OK, exit 0 | Codeword correct. Made-up word **lost**: `--continue`: "my earlier reply doesn't appear in this conversation". `--resume`: "I never replied with a made-up word. My only earlier turn was 'No response requested.'" No error, no warning on stderr. |
| **(ii)** ends after `tool_use` | cut the file right after the first `assistant` line containing a `tool_use` (Bash `echo TOOLOUT-42`); 10 later lines dropped | OK, exit 0 | OK, exit 0 | Codeword correct. Tool output: "unknown, because that call was interrupted before a result was recorded". |
| **(iii-a)** real `kill -9`, background Bash task in flight | see note below | OK, exit 0 | OK, exit 0 | Codeword correct. "I don't know whether the sleep finished … reported as 'stopped'". |
| **(iii-b)** real `kill -9`, foreground Bash call in flight | `python3 -c "import time; time.sleep(60); …"`; file had 1 `tool_use`, 0 `tool_result`; `kill -9 <claude pid>` ~4 s after the `tool_use` was on disk | OK, exit 0 | OK, exit 0 | Codeword correct. "The Bash command printed nothing I can confirm: the call was interrupted before a result came back, so I don't know whether it ran." |

Notes on the kill cases:
- **(iii-a)**: Claude Code **blocked** the foreground `sleep 60` ("Blocked: sleep 60 followed by: …"), so the model re-ran it with `run_in_background:true`. The kill therefore hit a run with a background task, not a foreground call. I kept it as its own case and ran (iii-b) with a command that is not blocked.
- Both real kills left a file that ended with a **complete line and a final newline**. I did not observe a torn line from a real SIGKILL. The torn lines in (i-a) and (i-b) are damage I made by hand, so they show what happens if a line is cut, for example by a copy or snapshot taken during a write. They do not show how often a kill produces one.
- After `kill -9 <claude>`, the tool's child processes (`zsh -c …` and the `python3`/`sleep`) were **not** killed. They were re-parented to PID 1 and kept running. I killed them by PID after checking their command lines.

### Evidence (what Claude Code wrote on resume)
Session file after the (i-b) resume, trimmed (line numbers are file lines):
```
2   user      The codeword is PELICAN-7. …
18  assistant thinking
19  UNPARSEABLE (torn) len 1452          <- the cut line stays in the middle of the file
22  assistant "No response requested."   <- synthetic, written on resume
23  user      What codeword did I tell you …
26  assistant The codeword was PELICAN-7, but I never replied with a made-up word. …
```
After the (ii) and (iii-b) resumes, the dangling `tool_use` is closed by a synthetic result, then a synthetic assistant message:
```
20  assistant tool_use Bash
23  user      tool_result "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]"
24  assistant text "No response requested."
25  user      <the new prompt>
```
After the (iii-a) resume, the unfinished background task is reported to the model as a user message: `<task-notification> … <status>stopped</status> <summary>Background shell command didn't finish before the previous session ended</summary> <note>No completion record was found for it in the previous session. It may have been stop…`.
Docs agree: "a tool that was still running when the previous process ended, for example in a crash, doesn't get rerun when you resume" ([Manage sessions](https://code.claude.com/docs/en/sessions#what-a-resumed-session-restores)) (docs).

### Things that matter for the factory
1. **A cut assistant line is dropped without any signal** (i-b). The resumed run starts one message earlier than the caller thinks. Nothing in the exit code or stderr says so.
2. **The torn line is never repaired.** It stays in the file as an unparseable line. I did not resume the same file a second time, so whether a second resume still works is (untested).
3. **Two `result` events in one run (iii-a only).** The stream for both resume forms had two `result` events: a first one with `num_turns: 0` and `result: ""` (it handles the "stopped" task notification), then the real answer. All other 9 resume runs had exactly one. A caller that takes the first `result` event gets an empty string in this case. `claude.ts` writes the whole stream to `TRANSCRIPT_FILE`; whatever reads it should take the last `result` event.
4. **An interrupted tool may have taken effect.** The model is told the outcome is unknown, and its instruction is to check. A resume prompt should still say "verify the work tree before continuing".
5. Both `--continue` and `--resume <id>` kept the **same** `session_id` (all 11 resume runs). `-p --continue` finds `-p` sessions, as the docs say (docs, [sessions](https://code.claude.com/docs/en/sessions#-loop--p-agent-sdk-and-background-sessions)); it worked in every case here.

**Confidence.** High that resume does not error on these damage types (11 runs, same result in both resume forms). Medium on "silently drops a cut assistant line": one case, one model. Low on how often a real kill tears a line (0 of 2 here). Not tested: a larger model, a file restored into a different sandbox or cwd, a second resume of a torn file, a file with a torn **user** or `tool_result` line, and the `bypassPermissions` mode the factory uses.

**What it means.**
- **(b) snapshot + `--continue`:** the open risk in `durability_options.md` ("`docker commit` while Claude writes the session file … torn last line") is **smaller than feared**. A torn or half-written tail did not stop a resume. The cost is at most the last assistant message plus the in-flight tool call, whose outcome becomes "unknown". The plan does not need "stop Claude first" for file safety. It may still want it so the work tree is not changing during the snapshot.
- **(c) periodic checkpoints:** copying the live `.jsonl` while Claude runs is safe for the same reason. A copy that ends in the middle of a line or after a `tool_use` still resumes. The loss window is "the last N minutes", as already planned.
- **Re-attach (a):** if the Claude process dies but the sandbox lives, `claude -p --continue` in the same cwd is a working fallback. The resume prompt should say that the last tool call is unverified, and the caller must handle the extra empty `result` event and the orphaned tool child processes.

---

## Question 12. Re-attach via background sessions (`claude --bg`)

**Answer.** `--bg` exists in 2.1.332 and works: I started a session, killed the launching shell, and from a new shell read its state, its terminal output and its final result without the original process. It is **not a drop-in replacement** for the factory's `claude -p` call: it rejects `-p`, needs a per-directory trust step and a supervisor daemon, and gives no structured result stream.

### What the docs say (docs)
Sources: [Agent view / background sessions](https://code.claude.com/docs/en/agent-view), [Manage sessions](https://code.claude.com/docs/en/sessions#resume-a-running-background-session). Pages were read through a fetch tool that returns a summary, so quotes are as that tool returned them.
- Commands: `claude --bg "<prompt>"` (or `--background`), `claude agents` (`--json`, `--all`, `--cwd`), `claude attach <id|name>`, `claude logs <id|name>`, `claude stop|kill <id>`, `claude respawn <id>`, `claude rm <id>`, `claude daemon status|logs|stop`.
- "The supervisor is a background service that runs your background sessions so they keep working after you close agent view or your terminal." Each session is its own process under the supervisor. A finished or waiting session with no client attached is stopped after about an hour; its conversation stays on disk. An unexpectedly exited process "can be restarted" by the supervisor.
- "Claude Code rejects `--bg` combined with `-p` or `--print` before any session is created."
- Shutdown or reboot stops running sessions. "If the supervisor itself dies (macOS/Linux), sessions stop unless a new supervisor connects within about a minute."
- A background session dispatched with `--bg` "move[s] into a git worktree under `.claude/worktrees/` before editing files"; `worktree.bgIsolation: "none"` turns that off.
- "If you authenticate with an environment variable such as `CLAUDE_CODE_OAUTH_TOKEN`, run `claude agents` from a shell where the variable is set" (the supervisor, not your command, holds the environment).
- `claude agents --json` is "the supported way to read session state from outside Claude Code". The docs warn that the files under `~/.claude/jobs/<id>/` "are not a stable interface".
- `claude -p --resume <id>` on a session that is running in the background is refused (see below).

### What I ran (observed)
1. First attempt failed twice, before any session was created:
   - `--allowedTools` swallowed the positional prompt: `"The codeword is PELICAN-7…" was read as a value of --allowedTools, not as a prompt`. Fix: put `--` before the prompt.
   - `Workspace not trusted. Run `claude` in /tmp/spike-b/bg once and accept the trust prompt, then retry.` `-p` does not record trust. I accepted the trust dialog once in a pty (`script -qec "claude --setting-sources project --strict-mcp-config …"`, keys Down + Enter, then `/exit`). That wrote `projects["/tmp/spike-b/bg"].hasTrustDialogAccepted = true` into `~/.claude.json` (removed in Cleanup).
2. Launch, from a throwaway `setsid` shell:
   ```
   claude --bg --name spikeb-test --setting-sources project --strict-mcp-config \
     --model claude-haiku-5-5 --effort low --tools Bash --allowedTools Bash -- \
     "The codeword is PELICAN-7. Use the Bash tool in the foreground to run exactly: python3 -c \"import time; time.sleep(45); print(\\\"BG-SLEPT\\\")\" . Then finish with a one-line report that starts with RESULT: …"
   ```
   Output: `Starting background service…` / `backgrounded · f1c14335 · spikeb-test`; the command returned in under 10 s with exit 0. `claude daemon status` then showed `origin: transient — started on-demand by claude --bg`; before this it said `not running`.
3. About 18 s later I `kill -9`'d the launcher shell's whole process group (`kill -9 -- -<pgid>`; `ps -g` was empty afterwards).
4. From a fresh shell: `claude agents --json --cwd /tmp/spike-b/bg` →
   `{'id': 'f1c14335', 'state': 'working', 'status': 'busy', 'sessionId': 'f1c14335-b9ec-4c50-853d-14cd12e6107c', 'name': 'spikeb-test', 'cwd': '/tmp/spike-b/bg', 'startedAt': 1796050262383, 'pid': 1101369, 'kind': 'background'}`.
   `claude logs spikeb` printed the terminal screen (the prompt, the spinner). I polled every 5 s: `working` ×5, then `done` at about 30 s after the first poll.
5. Final state: `{'state': 'done', 'status': 'idle', …}` (no result field in `--json`). `claude logs spikeb` ended with `RESULT: PELICAN-7 — the Bash tool printed "BG-SLEPT" after the 45-second sleep.` (the logs output is a terminal render: colour codes, spinner frames, and in my capture the spaces collapsed).
6. Other places the result was readable without the original process:
   - Transcript: `~/.claude/projects/-tmp-spike-b-bg/f1c14335-….jsonl` has the `tool_use`, the `tool_result` `"BG-SLEPT"` and the final assistant text (4 message lines).
   - `~/.claude/jobs/f1c14335/state.json` has `state: done`, `detail`, `output: {"result": "PELICAN-7 — the Bash tool printed \"BG-SLEPT\" …"}`, `tokens`, `sessionId`, and `respawnFlags` (the launch flags were saved). The docs call this file unstable.
7. `claude -p --resume f1c14335-… --output-format json "…"` on the finished session → exit 1, stdout not JSON, stderr: `Error: That session is running in the background (f1c14335). Run `claude attach f1c14335` to open it, or `claude stop f1c14335` first to resume it here. Add --fork-session to branch off a copy instead.` So after `done`, the idle worker still owns the session until it is stopped.
8. Launch flags that took effect: banner `Haiku 5.5 with low effort` (so `--model`, `--effort`), `--name`, `--setting-sources project`, `--strict-mcp-config`, `--tools Bash`, and `--allowedTools Bash` (the Bash call ran without a prompt).

### Hook safety for this part
I did not test whether a `--bg` worker honours `--settings '{"disableAllHooks":true}'`, so I did not rely on it. Instead I used `--setting-sources project`, which the docs say carries over to backgrounded sessions (v2.1.281 note). I checked the mechanism with a canary SessionStart hook in the scratch project's own `.claude/settings.json` and a `--debug-file` run: with `--setting-sources project` the debug log registered only the canary hook (0 mentions of `link-claude-skills`, `herdr`, `block-destructive`). The canary fired once for the background session (`canary.txt`, 1 line). I did not capture a debug log from the background worker itself, so "no user hook ran in the worker" rests on the `--setting-sources` docs plus the `-p` check, plus a read-only check that the skills hook had nothing to delete (0 dirs without `SKILL.md`, 0 non-link entries in `~/.claude/skills`).

### Could this replace the factory's foreground `claude -p`?
Not as a drop-in. Reasons, each with its status:
- `--bg` cannot be combined with `-p` (docs; I did not run that combination). There is no `--output-format stream-json` stream, and the docs list `--output-format`/`--max-turns`/`--max-budget-usd` as flags that stop a resume from attaching. Whether `--bg` accepts `--max-turns` or `--permission-mode bypassPermissions` (both used in `claude.ts`) is (untested).
- The result is not a structured stream. The supported scriptable surface is `claude agents --json` (state only). The final text is in `state.json` (unstable file) or the transcript JSONL, or scraped from `claude logs`. The factory's `TRANSCRIPT_FILE` (stream-json) and its cost/turn data have no equivalent.
- A supervisor daemon must run in the sandbox. It started on demand and exited by itself after my session was removed (it was gone before my `daemon stop --any`). If it dies, running sessions stop (docs, untested).
- Per-directory trust is required and cannot be accepted from a script (`Workspace not trusted` error). `/workspace/repo` would need a trust entry in the sandbox's `~/.claude.json`.
- In a git repo, `--bg` moves the session into a worktree by default (docs, untested here: my scratch dir is not a git repo). That conflicts with the factory's fixed `/workspace/repo` and its bundle step. `worktree.bgIsolation: "none"` should turn it off (docs, untested).
- Auth: the docs say the supervisor's environment matters (see above). The factory passes the token only in the environment of the one command that runs Claude ([`claude.ts:4-6`](../../../apps/backend/src/claude.ts)). With `--bg` the token would have to be in the supervisor's environment. (untested)
- `-p --resume <id>` is refused while the worker is alive, so a "continue after crash" step must `claude stop` first (observed).

### What survives if the parent shell dies
- **Observed:** the launching shell's whole process group was killed with SIGKILL while the session was mid tool call. The session kept running and finished. `--bg` returns before the work starts, so the launching shell is never the parent of the work; the daemon is.
- **Docs, untested:** the daemon dying stops sessions after about a minute unless a new one connects; a machine or container restart stops them (`failed` within 48 h, then `stopped`); attaching or replying restarts from the saved conversation.
- **Not tested:** whether the daemon survives when its starting command is killed by execd's process-group kill (my launcher was a `setsid` shell, and `claude --bg` had already returned).

**Confidence.** High that `--bg` + `agents --json` + `logs` + the transcript give state and result without the launcher (1 session, full run). Medium-low on everything marked docs or untested.

**What it means.**
- **Re-attach idea:** it does what the re-attach idea needs on the **reading** side (find the run by id, read progress and result from another process) and decouples Claude from the launching command. It is more machinery than the option in (a) of `durability_options.md` (start Claude with execd `background: true`, store the command id, or poll a sentinel file). I would only use `--bg` if the execd test (open question 1) shows that a foreground command dies when its client disconnects, and then only after testing the untested points above (token in the supervisor, worktree isolation off, daemon survival under execd).
- **(b):** `--bg` sessions are resumable with `claude attach`/`respawn` from the saved conversation, which is the same mechanism as `--continue`; it adds nothing to the snapshot plan.
- **(c):** the transcript file in `~/.claude/projects/…` is the same format for `--bg` sessions, so a copy-out loop would work the same way.

---

## Cleanup

**Started and stopped**

| What I started | How I stopped it |
|---|---|
| 19 model runs (`claude -p`, haiku): base 3, ia 2, ib 3, ii 3, iii 3, iiib 3, control 2 (`ctl`, `dbg`), plus 1 background session. No run was left in the background. | Each ran to exit, except the two I killed on purpose. |
| `claude` pid 1075557 (case iii-a), pid 1084206 (case iii-b) | `kill -9` (the test). Both confirmed gone. |
| Orphans of those kills: `zsh -c …` 1076024 + `sleep 60` 1076026; `zsh -c …` 1084532 + `python3 … time.sleep(60)` 1084534 | `kill` (SIGTERM) by PID after reading their command lines (they were in my recorded descendant lists). Confirmed gone. |
| `computer-use-linux mcp` child (pid 1084284) from the user's MCP config, started by my first 15 runs | Exited by itself when its `claude` parent died. Later runs used `--strict-mcp-config`. |
| Background session `f1c14335` and the transient supervisor daemon (pid 1100856) | `claude stop f1c14335`, `claude rm f1c14335`. The daemon had already exited by itself when I ran `claude daemon stop --any` (`no daemon running`). `daemon status` before the test also said `not running`. |
| Launcher shells (`setsid bash … ; exec sleep 600`) | `kill -9 -- -<pgid>` (second one) and `kill -9` (first one, a failed launch). `ps` shows none left. |
| Two pty runs of interactive `claude` for the trust dialog (no prompts sent, no model calls) | Ended with `/exit`. |

I did not signal any other process. The factory's own `claude -p` run (pid 1004221 at the start) and the T3 `claude` sessions were not touched.

**Removed**
- Session data for the seven scratch cwds (`/tmp/spike-b/{base,ia,ib,ii,iii,iiib,bg}`): `claude purge -y <path>` once per path (after `--dry-run` showed each plan was only that project folder; never `--all`). This also removed `projects["/tmp/spike-b/bg"]` (the trust entry) from `~/.claude.json`. Checked afterwards: 0 `spike-b` folders in `~/.claude/projects`, 0 `spike-b` entries in `~/.claude.json`. Copies of the transcripts are in `/tmp/spike-b/transcripts/`.

**Left behind (not mine to delete, per the rules)**
- `~/.claude/daemon/{auth,control.key,dispatch,gateway-routed,roster.json}` and `~/.claude/jobs/pins.json`: created by the background supervisor on first start. `~/.claude/daemon/` existed but was empty before. `~/.claude/jobs/` did not exist.
- `purge` notes that `~/.claude/backups/` "may still contain this project entry in old `.claude.json` snapshots"; they rotate out (at most 5 kept).
- Ordinary per-run state that `claude` writes itself: `~/.claude/session-env/`, `shell-snapshots/`, `telemetry/`.
- `/tmp/spike-b/` (scripts, outputs, transcript copies) and `/tmp/claude-1000/-tmp-spike-b-*` task output dirs.

**Safety rules, as followed**
- Hooks: the user's `~/.claude/settings.json` has two SessionStart hooks (`link-claude-skills.sh`, `herdr-agent-state.sh`) and a PreToolUse Bash hook (`block-destructive.sh`). `-p` runs used `--settings '{"disableAllHooks":true}'` (no hook events in any `--include-hook-events` stream; I had no safe positive control, since a control run would fire the user's hooks). The background run used `--setting-sources project` (checked with the debug log above). The `link-claude-skills.sh` hook would `rm -rf` unlinked entries, so I also checked read-only that it had nothing to delete.
- `settings.json` also holds `env` values with a base URL and an auth token. I read the file, never printed or copied those values, and passed no credential on any command line. The runs used whatever auth `claude` resolved itself.
- Only `Bash` was allowed (`--tools Bash --allowedTools Bash`); `--dangerously-skip-permissions` was never used. Every run's cwd was under `/tmp/spike-b/`.
- No file in the repo changed except this note: `git status --short` shows only the untracked `research_notes/Agent durability tools/` folder that was already there.
- No web search was made. Three doc pages on code.claude.com were fetched (sessions, agent view in two parts, settings), with generic prompts; no repo or organization name was sent.
