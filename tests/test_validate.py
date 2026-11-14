import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FACTORY_DIRS = ["factory.yaml", "schemas", "skills", "policies", "workflows"]


def copy_factory(tmp_path: Path) -> Path:
    for name in FACTORY_DIRS:
        src = ROOT / name
        if src.is_dir():
            shutil.copytree(src, tmp_path / name)
        else:
            shutil.copy(src, tmp_path / name)
    return tmp_path


def validate(path: Path) -> subprocess.CompletedProcess:
    return subprocess.run([str(ROOT / "scripts" / "validate.sh"), str(path)], capture_output=True, text=True)


def test_repo_is_valid():
    r = validate(ROOT)
    assert r.returncode == 0, r.stderr


def test_malformed_factory_yaml_fails(tmp_path):
    d = copy_factory(tmp_path)
    (d / "factory.yaml").write_text("version: 1\nagents: [unclosed\n")
    assert validate(d).returncode != 0


def test_schema_failing_factory_yaml_fails(tmp_path):
    d = copy_factory(tmp_path)
    text = (d / "factory.yaml").read_text().replace("max_fix_attempts: 2", "max_fix_attempts: many")
    (d / "factory.yaml").write_text(text)
    r = validate(d)
    assert r.returncode != 0
    assert "max_fix_attempts" in r.stderr


def test_same_model_for_coder_and_verifier_fails(tmp_path):
    d = copy_factory(tmp_path)
    text = (d / "factory.yaml").read_text().replace("claude-opus-5-5", "claude-sonnet-5-5")
    (d / "factory.yaml").write_text(text)
    assert validate(d).returncode != 0
