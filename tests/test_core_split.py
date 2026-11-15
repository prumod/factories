"""The core holds no organization-specific values (scripts/check-core.sh)."""
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def run(cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run([str(cwd / "scripts" / "check-core.sh")], capture_output=True, text=True, cwd=cwd)


def core_copy(tmp_path: Path) -> Path:
    for name in ["orchestrator", "adapters", "schemas", "scripts"]:
        shutil.copytree(ROOT / name, tmp_path / name, ignore=shutil.ignore_patterns("__pycache__"))
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, check=True)
    return tmp_path


def test_repo_core_is_generic():
    r = run(ROOT)
    assert r.returncode == 0, r.stderr


def test_org_value_in_core_fails(tmp_path):
    d = core_copy(tmp_path)
    assert run(d).returncode == 0
    for value in ["acme/prumod-api", "claude-sonnet-5-5", "factory-agent:local", "node:22-bookworm-slim"]:
        f = d / "orchestrator" / "leak.py"
        f.write_text(f'DEFAULT = "{value}"\n')
        subprocess.run(["git", "add", "-A"], cwd=d, check=True)
        r = run(d)
        assert r.returncode != 0, value
        assert "leak.py" in r.stderr
