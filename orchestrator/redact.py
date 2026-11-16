"""Redaction of secret values from everything the factory stores or posts."""
from __future__ import annotations

import os
import re

import yaml

from orchestrator.config import DEFINITION_DIR, REDACTION_POLICY

REDACTED = "[REDACTED]"


class Redactor:
    def __init__(self, policy_path: str | None = None):
        path = policy_path or os.path.join(DEFINITION_DIR, REDACTION_POLICY)
        with open(path) as f:
            policy = yaml.safe_load(f)
        self.env_names = policy["env_values"]
        self.patterns = [re.compile(p) for p in policy["patterns"]]

    def values(self) -> list[str]:
        vals = [os.environ.get(n, "") for n in self.env_names]
        return sorted({v for v in vals if len(v) >= 8}, key=len, reverse=True)

    def text(self, s: str) -> str:
        for v in self.values():
            s = s.replace(v, REDACTED)
        for p in self.patterns:
            s = p.sub(REDACTED, s)
        return s

    def bytes(self, b: bytes) -> bytes:
        try:
            return self.text(b.decode("utf-8")).encode("utf-8")
        except UnicodeDecodeError:
            for v in self.values():
                b = b.replace(v.encode(), REDACTED.encode())
            return b
