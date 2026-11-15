"""Code holds no organization or person data (scripts/check-core.sh), proven on a scratch copy."""
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
TREE = ["orchestrator", "adapters", "schemas", "scripts", "docker", "deploy", "Dockerfile",
        "factory.yaml", "agents", "automations", "runners", "skills", "policies"]


def run(cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run([str(cwd / "scripts" / "check-core.sh")], capture_output=True, text=True, cwd=cwd,
                          env={"PATH": "/usr/bin:/bin"})


@pytest.fixture
def scratch(tmp_path: Path) -> Path:
    """A git copy of the code and the definition; violations go here, never into the branch."""
    # Tracked files only: never deploy/.env or run data.
    tracked = subprocess.run(["git", "ls-files", "-z", "--", *TREE], cwd=ROOT, check=True,
                             capture_output=True, text=True).stdout.split("\0")
    for rel in filter(None, tracked):
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / rel, tmp_path / rel)
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, check=True)
    return tmp_path


def test_repo_code_is_generic():
    r = run(ROOT)
    assert r.returncode == 0, r.stderr


# One violation per kind the rule names; each is read from the definition or is a fixed pattern.
VIOLATIONS = {
    "target repo": 'REPO = "prumod/factory-test"\n',
    "owner": 'OWNER = "prumod"\n',
    "alias": 'ALIAS = "Prumod"\n',
    "label": 'LABEL = "factory:Prumod"\n',
    "login": 'ASSIGNEE = "TiagoJacinto"\n',
    "model id": 'MODEL = "claude-sonnet-5-5"\n',
    "runner image": 'IMAGE = "node:22-bookworm-slim"\n',
    "env target repo": 'import os\nREPO = os.environ.get("FACTORY_TARGET_REPO")\n',
    "env trigger label": 'import os\nLABEL = os.environ["FACTORY_TRIGGER_LABEL"]\n',
    "env other FACTORY_*": 'from orchestrator import config\nX = config.env("FACTORY_ASSIGNEES")\n',
}


@pytest.mark.parametrize("kind", VIOLATIONS)
def test_violation_in_code_fails_then_passes_when_removed(scratch, kind):
    assert run(scratch).returncode == 0
    leak = scratch / "orchestrator" / "leak.py"
    leak.write_text(VIOLATIONS[kind])
    subprocess.run(["git", "add", "-A"], cwd=scratch, check=True)
    r = run(scratch)
    assert r.returncode != 0, kind
    assert "orchestrator/leak.py" in r.stderr
    leak.unlink()
    subprocess.run(["git", "add", "-A"], cwd=scratch, check=True)
    assert run(scratch).returncode == 0


def test_shell_env_read_fails(scratch):
    f = scratch / "scripts" / "leak.sh"
    f.write_text('#!/bin/sh\necho "${FACTORY_TRIGGER_LABEL:-x}"\n')
    subprocess.run(["git", "add", "-A"], cwd=scratch, check=True)
    r = run(scratch)
    assert r.returncode != 0 and "scripts/leak.sh" in r.stderr


def test_literal_list_follows_the_definition(scratch):
    """A value is found because the definition sets it, not because the script names it."""
    leak = scratch / "adapters" / "leak.py"
    leak.write_text('ASSIGNEE = "acme-bot"\n')
    subprocess.run(["git", "add", "-A"], cwd=scratch, check=True)
    assert run(scratch).returncode == 0
    a = scratch / "automations/issue-assigned/automation.md"
    a.write_text(a.read_text().replace("assignees: [", "assignees: [acme-bot, "))
    subprocess.run(["git", "add", "-A"], cwd=scratch, check=True)
    r = run(scratch)
    assert r.returncode != 0 and "adapters/leak.py" in r.stderr
