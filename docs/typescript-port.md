# Port the core from Python to TypeScript

Status: done. Stages 0 to 6 are complete; acceptance passed on the TypeScript core and the Python code is deleted.

## Goal and rules

- The whole core moves to TypeScript: `orchestrator/`, `adapters/`, `scripts/validate.py`, the unit tests, the Dockerfile and CI.
- The definition files (`factory.yaml`, `agents/`, `automations/`, `runners/`, `skills/`, `policies/`, `messages/`) and `apps/backend/schemas/*.json` do not change. They are the contract between the core and any organization.
- Do not keep a compatibility layer. When the TypeScript core passes acceptance, delete the Python code (`AGENTS.md`, backward-compatibility rule).
- Do not weaken or edit `docs/agents/verification/scripts/acceptance.sh` or its checks to make the port pass.

## What must stay the same

These are the observable contracts. Acceptance and the host scripts depend on them, and everything behind them may change (`docs/agents/verification/README.md`).

| Contract | Detail |
|---|---|
| Host interfaces | `deploy/docker-compose.yml` (`up -d --wait` healthy), `scripts/validate.sh [DIR]`, `scripts/run-record.sh --issue`, `scripts/sandbox-exec.sh -- CMD`. |
| Run record | Validates against `apps/backend/schemas/run-record.schema.json`; carries `superplane_work_order_id`; `transcripts` and `evidence` paths readable from the host. |
| Postgres schema | Same tables (`runs`, `run_states`, `steps`, `effects`) and columns, including `runs.automation`. A deployed database keeps working. |
| Idempotent effects | Same comment marker keys and `effects` keys, so a restarted TypeScript factory does not repeat a comment, push or PR. |
| State machine | Same states and transitions (`orchestrator/engine.py:3`), every change through one `move` that writes `run_states`. |
| Secrets | GitHub token stays in the `factory` service; sandboxes never receive it; stored text goes through redaction first; Claude runs on `CLAUDE_CODE_OAUTH_TOKEN` only. |

## Module map

The image is already `node`-based and installs its global tools with bun, so Node is present. Python is used only for the core.

| Python | TypeScript | Notes |
|---|---|---|
| `config.py`, `messages.py` | `apps/backend/src/config.ts`, `apps/backend/src/messages.ts` | `yaml` package. Same `factory_version` idea (content hash); the value changes because the code changes. |
| `scripts/validate.py` | `apps/backend/src/validate.ts` | `ajv` (draft 2020-12) replaces `jsonschema`. `validate.sh` calls `node`. |
| `redact.py`, `tamper.py`, `records.py` | `apps/backend/src/redact.ts`, `apps/backend/src/tamper.ts`, `apps/backend/src/records.ts` | Pure logic. |
| `adapters/github.py`, `intake.py`, `notify.py` | `apps/backend/src/adapters/*` | Built-in `fetch` replaces `httpx`. |
| `db.py` | `apps/backend/src/db.ts` | `postgres` (or `pg`); keep the advisory lock and the same SQL. |
| `engine.py` | `apps/backend/src/engine.ts` | One scheduler loop owns every transition. |
| `steps.py`, `gitops.py`, `claude.py` | `apps/backend/src/steps.ts`, `apps/backend/src/gitops.ts`, `apps/backend/src/claude.ts` | `child_process` for `git` and the `claude` CLI. |
| `opensandbox.py`, `superplane.py` | `apps/backend/src/opensandbox.ts`, `apps/backend/src/superplane.ts` | HTTP clients. |
| `api.py`, `cli.py` | `apps/backend/src/api.ts`, `apps/backend/src/cli.ts` | Node `http`; same CLI verbs (`serve`, `run-record`, `sandbox-exec`). |
| `tests/*.py` | `apps/backend/test/*.test.ts` | `vitest`. Each Python test case is ported 1:1 first, then extended. |

Also changed at the end: `Dockerfile` (drop venv and pip), `.github/workflows/validate.yml`, `scripts/run-record.sh`, `scripts/sandbox-exec.sh`, `scripts/validate.sh`, `scripts/check-core.sh` (its inline Python), `deploy/init.sh` (inline Python), `requirements.txt` (deleted), `CODING_STANDARDS.md` (it says Python 3.11+), `AGENTS.md`.

## Stages

Each stage ends with its ported tests passing, a diff review against the Python it replaces, and a short note of anything it could not port.

| # | Stage | Exit check |
|---|---|---|
| 0 | Scaffold: `package.json`, `tsconfig.json` (strict), `vitest`, one CI job for `tsc` and tests. TypeScript lives in `apps/backend/src/` and `apps/backend/test/` while Python still runs. | `bun run test` runs and passes an empty suite in CI. |
| 1 | Definition loading, messages, validator. | `validate.ts` and `validate.py` give the same verdict on the repo and on every invalid-definition test case. |
| 2 | Pure logic: redaction, tamper check, records, GitHub intake and notifier. | Ported `test_redact`, `test_tamper`, `test_adapters` pass. |
| 3 | Database and the engine state machine. | Ported `test_engine_dispatch` passes; a run reaches every state against a real Postgres in a test. |
| 4 | Steps: git operations, push broker, sandbox and Claude runners, SuperPlane client. | Ported `test_claude_runner` and `test_core_split` pass; one step runs end to end in a sandbox. |
| 5 | CLI, API, Dockerfile, compose, host scripts, CI. | `docker compose up -d --wait` is healthy with the TypeScript image. |
| 6 | Acceptance, then delete the Python code and `requirements.txt`, and update the standards. | `acceptance.sh` passes every check, unmodified. |

Stages 1 and 2 are independent and can run in parallel, each in its own worktree. Stages 3 to 6 run in order.

## Who does what

- Plan, design decisions and review of each stage: the current model (Opus 5.5), high effort.
- Dispatch and the checklist: Sonnet 5.5.
- Implementation: Sonnet 5.5 for stages 1, 2 and 5. Opus 5.5 for stages 3 and 4 (state machine, push broker, tamper check, sandbox runners), where a mistake costs the most.
- Evaluation: the ported tests, the Opus diff review, and `acceptance.sh` at stage 6.

## Risks and unverified points

- **Acceptance is the only end-to-end proof.** It needs docker, `gh`, a Claude token and the real `prumod/factory-test` repo. I have not run it in this session, so I do not know it passes today on the Python core.
- **Behavior in the Python that no test covers** (retry timing, the one-second comment-ordering sleep at `steps.py:378`, restart recovery at `engine.py:42`) can change silently. Stage reviews must read those paths and add a test for each one.
- **Library differences:** `ajv` and `jsonschema` can differ on edge cases of the same schema, so stage 1 compares verdicts on the invalid cases and the repo.
- **Database client choice** (`postgres` or `pg`) is open until stage 3. Pick the one whose transaction and advisory-lock behavior matches `db.py`.
- **Optional after the port:** a TypeScript template or JSX renderer for the Plan, Verdict and PR-body markdown. Keep it out of the port, so the port stays a like-for-like move.
