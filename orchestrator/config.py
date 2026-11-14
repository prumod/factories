"""Factory configuration: factory.yaml plus environment overrides."""
from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass, field

import yaml

HOME = os.environ.get("FACTORY_HOME", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_DIR = os.environ.get("FACTORY_DATA_DIR", "/var/lib/factory")

VERSIONED = ("factory.yaml", "skills", "workflows", "policies", "schemas", "adapters", "runners", "orchestrator")


def _version(root: str) -> str:
    """Content hash of every factory-as-code file: the factory_version of a run."""
    h = hashlib.sha256()
    for top in VERSIONED:
        path = os.path.join(root, top)
        files = [path] if os.path.isfile(path) else sorted(
            os.path.join(d, f) for d, _, fs in os.walk(path) for f in fs
            if not f.endswith(".pyc") and "__pycache__" not in d
        )
        for f in files:
            h.update(os.path.relpath(f, root).encode())
            with open(f, "rb") as fh:
                h.update(fh.read())
    return "sha256:" + h.hexdigest()[:16]


@dataclass
class Config:
    raw: dict
    root: str = HOME
    version: str = ""
    egress_allow: list = field(default_factory=list)

    @property
    def target_repo(self) -> str:
        return os.environ.get("FACTORY_TARGET_REPO") or self.raw["target"]["repo"]

    @property
    def trigger_label(self) -> str:
        return os.environ.get("FACTORY_TRIGGER_LABEL") or self.raw["intake"]["trigger_label"]

    @property
    def base_branch(self) -> str:
        return self.raw["target"]["base_branch"]

    @property
    def branch_prefix(self) -> str:
        return self.raw["target"]["branch_prefix"]

    @property
    def protected_paths(self) -> list[str]:
        return self.raw["target"]["protected_paths"]

    @property
    def test_command(self) -> str | None:
        return self.raw["target"].get("test_command")

    def agent(self, role: str) -> dict:
        return self.raw["agents"][role]

    def limit(self, name: str) -> int:
        return int(self.raw["limits"][name])

    def timeout_s(self, state: str) -> int:
        return int(self.raw["timeouts_minutes"].get(state, 60)) * 60

    @property
    def sandbox(self) -> dict:
        return self.raw["sandbox"]

    @property
    def plan_approval_risks(self) -> list[str]:
        return (self.raw.get("plan_approval") or {}).get("required_for_risk", [])

    @property
    def notify_events(self) -> list[str]:
        return self.raw["notify"]["events"]

    @property
    def wait_for_checks(self) -> bool:
        return bool((self.raw.get("ci") or {}).get("wait_for_checks", True))


def load(root: str = HOME) -> Config:
    with open(os.path.join(root, "factory.yaml")) as f:
        raw = yaml.safe_load(f)
    cfg = Config(raw=raw, root=root, version=_version(root))
    with open(os.path.join(root, raw["sandbox"]["egress_policy"])) as f:
        cfg.egress_allow = yaml.safe_load(f)["allow"]
    return cfg


def env(name: str, default: str | None = None) -> str:
    v = os.environ.get(name, default)
    if v is None:
        raise RuntimeError(f"environment variable {name} is not set")
    return v
