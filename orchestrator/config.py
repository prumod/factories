"""Factory configuration: the Warp Factories v1alpha1 files plus environment overrides.

factory.yaml, agents/<name>/agent.md, automations/<name>/automation.md,
runners/<name>.yaml and skills/<name>/SKILL.md. The engine runs one agent per
agentType: FOREMAN for TRIAGE, SPEC for PLAN, IMPLEMENT for IMPLEMENT and REVIEW
for VERIFY. Run records keep the role names triage, planner, coder and verifier.
"""
from __future__ import annotations

import glob
import hashlib
import os
import re
from dataclasses import dataclass, field

import yaml

# The core (this code, schemas/, scripts/) lives in FACTORY_HOME. The organization's
# factory definition (factory.yaml, agents/, automations/, runners/, skills/, policies/)
# lives in FACTORY_DEFINITION_DIR, by default the same directory.
HOME = os.environ.get("FACTORY_HOME", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DEFINITION_DIR = os.environ.get("FACTORY_DEFINITION_DIR") or HOME
DATA_DIR = os.environ.get("FACTORY_DATA_DIR", "/var/lib/factory")

DEFINITION_FILES = ("factory.yaml", "agents", "automations", "runners", "skills", "policies")
CORE_FILES = ("orchestrator", "adapters", "schemas")
EGRESS_POLICY = "policies/egress.yaml"
REDACTION_POLICY = "policies/redaction.yaml"

# state -> (agentType, run-record role, result schema / step skill name)
STATE_AGENT = {
    "TRIAGE": ("FOREMAN", "triage", "triage"),
    "PLAN": ("SPEC", "planner", "plan"),
    "IMPLEMENT": ("IMPLEMENT", "coder", "implement"),
    "VERIFY": ("REVIEW", "verifier", "verify"),
}
FRONT_MATTER = re.compile(r"^---\n(.*?)\n---\n?(.*)$", re.S)
HTML_COMMENT = re.compile(r"<!--.*?-->\n?", re.S)


def split_front_matter(text: str) -> tuple[dict | None, str]:
    """(front matter, body) of a Markdown file; (None, text) when it has none."""
    m = FRONT_MATTER.match(text)
    if not m:
        return None, text
    return yaml.safe_load(m.group(1)), m.group(2)


def _version(definition_dir: str, core_dir: str) -> str:
    """Content hash of the definition and the core code: the factory_version of a run."""
    h = hashlib.sha256()
    for root, top in [(definition_dir, t) for t in DEFINITION_FILES] + [(core_dir, t) for t in CORE_FILES]:
        path = os.path.join(root, top)
        if not os.path.exists(path):
            continue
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
class Agent:
    name: str
    agent_type: str
    model: str
    runner: str
    prompt: str          # the agent.md body, without HTML comments (license notices)
    skills_dir: str      # agents/<name>/skills (may not exist)


@dataclass
class Config:
    raw: dict
    definition_dir: str = DEFINITION_DIR
    core_dir: str = HOME
    version: str = ""
    agents: dict[str, Agent] = field(default_factory=dict)          # by name
    automations: dict[str, dict] = field(default_factory=dict)      # by name: {"triggers", "instruction"}
    runners: dict[str, dict] = field(default_factory=dict)          # by name
    egress_allow: list = field(default_factory=list)

    @property
    def name(self) -> str:
        return self.raw["name"]

    @property
    def description(self) -> str:
        return self.raw["description"].strip()

    def _issue_trigger(self) -> dict:
        for a in self.automations.values():
            for t in a["triggers"]:
                if t["provider"] == "github" and t["event"] == "issue_labeled":
                    return t
        raise RuntimeError("no automation has a github issue_labeled trigger")

    @property
    def target_repo(self) -> str:
        r = self.raw["repositories"][0]
        return os.environ.get("FACTORY_TARGET_REPO") or f"{r['owner']}/{r['name']}"

    @property
    def trigger_label(self) -> str:
        return os.environ.get("FACTORY_TRIGGER_LABEL") or self._issue_trigger()["filter"]["labels"][0]

    @property
    def foreman_instruction(self) -> str:
        """Body of the automation whose trigger starts the run: the instruction the foreman receives."""
        trig = self._issue_trigger()
        return next(a["instruction"] for a in self.automations.values() if trig in a["triggers"])

    @property
    def base_branch(self) -> str:
        return self.raw["base_branch"]

    @property
    def protected_paths(self) -> list[str]:
        return self.raw["protected_paths"]

    @property
    def test_command(self) -> str | None:
        return self.raw.get("test_command")

    @property
    def poll_interval_s(self) -> int:
        return int(self.raw["poll_interval_seconds"])

    def limit(self, name: str) -> int:
        return int(self.raw[name])

    def timeout_s(self, state: str) -> int:
        return int(self.raw["timeouts_minutes"].get(state, 60)) * 60

    @property
    def sandbox_user(self) -> tuple[int, int]:
        u = self.raw["sandbox_user"]
        return int(u["uid"]), int(u["gid"])

    @property
    def plan_approval_risks(self) -> list[str]:
        return (self.raw.get("plan_approval") or {}).get("required_for_risk", [])

    @property
    def notify_events(self) -> list[str]:
        return self.raw["notify"]["events"]

    @property
    def wait_for_checks(self) -> bool:
        return bool(self.raw.get("wait_for_ci_checks", True))

    def agent_for_state(self, state: str) -> Agent:
        agent_type = STATE_AGENT[state][0]
        found = [a for a in self.agents.values() if a.agent_type == agent_type]
        if len(found) != 1:
            raise RuntimeError(f"need exactly one {agent_type} agent for {state}, found {len(found)}")
        return found[0]

    def agent_for_role(self, role: str) -> Agent | None:
        state = next((s for s, v in STATE_AGENT.items() if v[1] == role), None)
        return self.agent_for_state(state) if state else None

    def runner(self, name: str) -> dict:
        """The OpenSandbox sandbox spec for runners/<name>.yaml."""
        r = self.runners[name]
        return {"image": r["platform"]["linux"]["dockerImage"], "cpu": str(r["instanceShape"]["vcpus"]),
                "memory": f"{r['instanceShape']['memoryGb']}Gi", "setup": list(r.get("setupCommands") or [])}

    @property
    def default_runner(self) -> str:
        return self.raw["agentDefaults"]["runner"]

    @property
    def git_author_env(self) -> dict:
        """Name and email on every commit the factory makes."""
        a = self.raw["git_author"]
        return {"GIT_AUTHOR_NAME": a["name"], "GIT_AUTHOR_EMAIL": a["email"],
                "GIT_COMMITTER_NAME": a["name"], "GIT_COMMITTER_EMAIL": a["email"]}

    def schema_path(self, name: str) -> str:
        return os.path.join(self.core_dir, "schemas", name)

    def definition_path(self, rel: str) -> str:
        return os.path.join(self.definition_dir, rel)


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return f.read()


def load(root: str | None = None, core_dir: str = HOME) -> Config:
    """Load the definition in root (default FACTORY_DEFINITION_DIR)."""
    root = root or DEFINITION_DIR
    raw = yaml.safe_load(_read(os.path.join(root, "factory.yaml")))
    cfg = Config(raw=raw, definition_dir=root, core_dir=core_dir, version=_version(root, core_dir))
    defaults = raw["agentDefaults"]
    for path in sorted(glob.glob(os.path.join(root, "agents", "*", "agent.md"))):
        name = os.path.basename(os.path.dirname(path))
        front, body = split_front_matter(_read(path))
        cfg.agents[name] = Agent(name=name, agent_type=front["agentType"], model=front.get("model") or defaults["model"],
                                 runner=front.get("runner") or defaults["runner"],
                                 prompt=HTML_COMMENT.sub("", body).strip(),
                                 skills_dir=os.path.join(os.path.dirname(path), "skills"))
    for path in sorted(glob.glob(os.path.join(root, "automations", "*", "automation.md"))):
        front, body = split_front_matter(_read(path))
        cfg.automations[os.path.basename(os.path.dirname(path))] = {
            "triggers": front["triggers"], "instruction": HTML_COMMENT.sub("", body).strip()}
    for path in sorted(glob.glob(os.path.join(root, "runners", "*.yaml"))):
        cfg.runners[os.path.basename(path)[:-len(".yaml")]] = yaml.safe_load(_read(path))
    cfg.egress_allow = yaml.safe_load(_read(os.path.join(root, EGRESS_POLICY)))["allow"]
    return cfg


def env(name: str, default: str | None = None) -> str:
    v = os.environ.get(name, default)
    if v is None:
        raise RuntimeError(f"environment variable {name} is not set")
    return v
