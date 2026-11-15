"""IntakeAdapter interface and the marker the factory puts in its own comments."""
from __future__ import annotations

import re
from typing import Protocol

# Every comment the factory posts carries an invisible marker with an idempotency
# key, so a restarted run can tell which comments it already posted.
MARKER_RE = re.compile(r"<!-- factory:([A-Za-z0-9:._-]+) -->")


def marker(key: str) -> str:
    return f"<!-- factory:{key} -->"


def marker_key(body: str) -> str | None:
    m = MARKER_RE.search(body or "")
    return m.group(1) if m else None


class IntakeAdapter(Protocol):
    """A ticket source. Tickets are dicts that validate against schemas/ticket.schema.json."""

    def poll(self) -> list[dict]:
        """Return every open ticket that matches the intake trigger, oldest first."""

    def get(self, ref: str) -> dict:
        """Return one ticket (open or closed) by its ref, e.g. 'owner/repo#12'."""

    def comment(self, ref: str, key: str, body: str) -> str:
        """Post a comment once per key. Return the comment's URL (existing or new)."""

    def close(self, ref: str, reason: str) -> None:
        """Close the ticket. reason is 'completed' or 'not_planned'."""
