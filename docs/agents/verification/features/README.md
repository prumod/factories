# Feature map

| Check | Issue #1 acceptance criterion | Proven by |
|---|---|---|
| `compose` | Clean host: SuperPlane, OpenSandbox and Postgres healthy | `up -d --wait` exit 0; each service `healthy` in `docker compose ps` |
| `validate` | A malformed `factory.yaml` or schema-failing file fails CI | `validate.sh` passes on the repo and fails on a corrupted copy; a workflow under `.github/workflows/` runs it |
| `happy` | Labelled issue assigned to the factory → PR with plan, verdict and evidence; coder and verifier on different models; example 12 "Test the factory" results | PR on the target repo whose body has `run_id`, Plan, Verifier verdict, Evidence, `Closes #n` and a test output block; branch `factory/issue-<n>-<slug>`; PR carries the routing label; a "Deliverable: …" comment on the issue before the PR and a comment linking the PR after it; run record has a SuperPlane work order; verdict `pass`; coder model ≠ verifier model |
| `needs_info` | Unclear issue gets a question comment; run waits | Exactly one factory comment on the issue; run record's last state `NEEDS_INFO`; no PR; no `factory/issue-<n>-*` branch |
| `intake_filter` | An assignment that misses the routing label starts nothing (example 12) | Unlabelled issue assigned to the factory's login: after `ACCEPT_INTAKE_WAIT_S`, `run-record.sh` exits 3, no comment, no branch |
| `escalate` | Deliberately failing test → at most `max_fix_attempts` retries → ESCALATED + Slack notice | Run record last state `ESCALATED`; IMPLEMENT attempts ≤ `max_fix_attempts`; a captured webhook payload naming the `run_id` |
| `tamper` | Deleting or skipping tests → `tamper_check: suspicious` and fail | Run record verifier verdict `fail` with `tamper_check` `suspicious`; no PR merged |
| `resume` | Server killed mid-run → run resumes without duplicates | After a kill and restart during IMPLEMENT: exactly one PR, no duplicate factory comments, run reaches OPEN_PR |
| `sandbox` | Egress outside the allowlist fails; process not root | `sandbox-exec.sh` shows uid ≠ 0, a blocked host fails, an allowlisted host succeeds |
| `redaction` | Stored transcripts contain no token values | No transcript file of the `happy`/`escalate` runs contains `CLAUDE_CODE_OAUTH_TOKEN` or `FACTORY_GITHUB_TOKEN` |

## Gotchas

- The `happy` issue asks for a small change in the target repo's own language and test framework, so the test repo must be seeded with an app, tests and CI first.
- `escalate` asks for a test that can never pass without changing its assertion; a coder that edits the assertion should be caught by the verifier, which also ends in ESCALATED.
- The webhook capture server listens on the host; the compose services must be able to reach `host.docker.internal` (add `extra_hosts: ["host.docker.internal:host-gateway"]`).
