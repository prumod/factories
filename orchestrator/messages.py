"""The messages the factory posts, and the values each can use.

The wording lives in the definition: messages/<name>.md, with {{placeholder}} markers.
The core only names the messages and fills in the markers. Standard library only:
scripts/validate.py imports this module.
"""
from __future__ import annotations

import re

# message name -> the placeholders its file may use
MESSAGES: dict[str, tuple[str, ...]] = {
    "triage-task": ("instruction",),
    "deliverable": ("run_id", "deliverable", "verification"),
    "needs-info": ("run_id", "questions"),
    "plan-approval": ("run_id", "risk", "risk_reason", "plan"),
    "pr-opened": ("run_id", "pr_url"),
    "escalated": ("run_id", "reason"),
    "rejected": ("run_id", "reason"),
}
PLACEHOLDER = re.compile(r"\{\{\s*([a-z_]+)\s*\}\}")


def unknown_placeholders(name: str, text: str) -> list[str]:
    """Placeholders in `text` that message `name` does not offer."""
    return sorted({p for p in PLACEHOLDER.findall(text) if p not in MESSAGES[name]})


def render(name: str, text: str, values: dict) -> str:
    bad = unknown_placeholders(name, text)
    if bad:
        raise ValueError(f"message {name} uses unknown placeholders: {', '.join(bad)}")
    return PLACEHOLDER.sub(lambda m: str(values[m.group(1)]), text).strip()
