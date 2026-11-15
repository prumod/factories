"""Headless Claude Code on the subscription login.

The sandbox receives the subscription token only as CLAUDE_CODE_OAUTH_TOKEN in the
environment of the one command that runs Claude. ANTHROPIC_API_KEY is never set,
and --bare is not used because it ignores the token.
"""
from __future__ import annotations

import json
import shlex

RESULT_FILE = "/workspace/.factory/result.json"
TRANSCRIPT_FILE = "/workspace/.factory/transcript.jsonl"
STDERR_FILE = "/workspace/.factory/claude-stderr.txt"


def command(prompt: str, model: str, max_turns: int = 80) -> str:
    """Shell command that runs Claude Code headless in /workspace/repo."""
    args = [
        "claude", "-p", prompt,
        "--model", model,
        "--output-format", "stream-json",
        "--verbose",
        "--permission-mode", "bypassPermissions",
        "--max-turns", str(max_turns),
    ]
    return (
        "unset ANTHROPIC_API_KEY; cd /workspace/repo && "
        + " ".join(shlex.quote(a) for a in args)
        + f" > {TRANSCRIPT_FILE} 2> {STDERR_FILE}"
    )


def env(oauth_token_value: str) -> dict:
    return {
        "CLAUDE_CODE_OAUTH_TOKEN": oauth_token_value,
        "SUPERPLANE_RESULT_FILE": RESULT_FILE,
        "HOME": "/home/agent",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "DISABLE_AUTOUPDATER": "1",
        "DISABLE_TELEMETRY": "1",
        "DISABLE_ERROR_REPORTING": "1",
        "CI": "1",
    }


def prompt(agent_prompt: str, skill: str, extra: str = "") -> str:
    """The agent.md body is the prompt; the step contract comes from the factory-step skill."""
    return (
        f"{agent_prompt}\n\n---\n\nYou run as the `{skill}` step of an automated software factory. "
        f"Follow the `factory-step` skill (/home/agent/.claude/skills/factory-step/SKILL.md). Your inputs are in "
        f"/workspace/.factory/. When you finish, the file named by the SUPERPLANE_RESULT_FILE environment "
        f"variable must hold one JSON object that matches /workspace/schemas/{skill}.result.schema.json. "
        f"Nobody will answer questions; decide and act on your own.\n{extra}"
    ).strip()


def models_used(transcript: str) -> list[str]:
    """Models named in a stream-json transcript (init message and final usage)."""
    found: list[str] = []
    for line in transcript.splitlines():
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(ev, dict):
            continue
        if ev.get("type") == "system" and ev.get("model"):
            found.append(ev["model"])
        if ev.get("type") == "assistant":
            m = (ev.get("message") or {}).get("model")
            if m:
                found.append(m)
        if ev.get("type") == "result":
            found.extend((ev.get("modelUsage") or {}).keys())
    return sorted(set(found))


def final_result(transcript: str) -> dict | None:
    """The final 'result' event of a stream-json transcript, if any."""
    last = None
    for line in transcript.splitlines():
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(ev, dict) and ev.get("type") == "result":
            last = ev
    return last
