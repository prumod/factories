"""Notifier interface and the Slack incoming-webhook adapter."""
from __future__ import annotations

from typing import Protocol

import httpx


class Notifier(Protocol):
    def notify(self, event: str, run_id: str, ref: str, url: str, message: str) -> None:
        """Tell people that a run needs them. Raise on delivery failure."""


class SlackNotifier:
    def __init__(self, webhook_url: str):
        self.webhook_url = webhook_url

    def notify(self, event: str, run_id: str, ref: str, url: str, message: str) -> None:
        text = f"*{event}* factory run `{run_id}` for <{url}|{ref}>: {message}"
        payload = {
            "text": text,
            "blocks": [{"type": "section", "text": {"type": "mrkdwn", "text": text}}],
            "metadata": {"event_type": f"factory_{event.lower()}", "event_payload": {"run_id": run_id, "ref": ref}},
        }
        r = httpx.post(self.webhook_url, json=payload, timeout=15)
        if r.status_code >= 300:
            raise RuntimeError(f"Slack webhook returned HTTP {r.status_code}")


class NullNotifier:
    def notify(self, event: str, run_id: str, ref: str, url: str, message: str) -> None:
        return None
