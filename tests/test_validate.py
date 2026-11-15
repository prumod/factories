import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFINITION = ["factory.yaml", "agents", "automations", "runners", "skills", "policies"]


def copy_definition(tmp_path: Path) -> Path:
    for name in DEFINITION:
        src = ROOT / name
        if src.is_dir():
            shutil.copytree(src, tmp_path / name)
        else:
            shutil.copy(src, tmp_path / name)
    return tmp_path


def validate(path: Path) -> subprocess.CompletedProcess:
    return subprocess.run([str(ROOT / "scripts" / "validate.sh"), str(path)], capture_output=True, text=True)


def edit(path: Path, old: str, new: str) -> None:
    text = path.read_text()
    assert old in text
    path.write_text(text.replace(old, new))


def test_repo_definition_is_valid():
    r = validate(ROOT)
    assert r.returncode == 0, r.stderr


def test_definition_copy_is_valid(tmp_path):
    r = validate(copy_definition(tmp_path))
    assert r.returncode == 0, r.stderr


def test_malformed_factory_yaml_fails(tmp_path):
    d = copy_definition(tmp_path)
    (d / "factory.yaml").write_text("schemaVersion: v1alpha1\nrepositories: [unclosed\n")
    assert validate(d).returncode != 0


def test_schema_failing_factory_yaml_fails(tmp_path):
    d = copy_definition(tmp_path)
    edit(d / "factory.yaml", "max_fix_attempts: 2", "max_fix_attempts: many")
    r = validate(d)
    assert r.returncode != 0
    assert "max_fix_attempts" in r.stderr


def test_wrong_schema_version_fails(tmp_path):
    d = copy_definition(tmp_path)
    edit(d / "factory.yaml", "schemaVersion: v1alpha1", "schemaVersion: v2")
    assert validate(d).returncode != 0


def test_reviewer_on_the_implementer_model_fails(tmp_path):
    d = copy_definition(tmp_path)
    edit(d / "agents/reviewer/agent.md", "model: claude-opus-5-5\n", "")
    r = validate(d)
    assert r.returncode != 0
    assert "different model" in r.stderr


def test_two_foremen_fail(tmp_path):
    d = copy_definition(tmp_path)
    shutil.copytree(d / "agents/foreman", d / "agents/foreman-two")
    r = validate(d)
    assert r.returncode != 0
    assert "FOREMAN" in r.stderr


def test_unknown_agent_type_fails(tmp_path):
    d = copy_definition(tmp_path)
    edit(d / "agents/spec/agent.md", "agentType: SPEC", "agentType: PLANNER")
    assert validate(d).returncode != 0


def test_agent_without_front_matter_fails(tmp_path):
    d = copy_definition(tmp_path)
    (d / "agents/spec/agent.md").write_text("# Spec\nNo front matter.\n")
    assert validate(d).returncode != 0


def test_missing_runner_fails(tmp_path):
    d = copy_definition(tmp_path)
    (d / "runners/linux-agent.yaml").rename(d / "runners/other.yaml")
    r = validate(d)
    assert r.returncode != 0
    assert "linux-agent" in r.stderr


def test_runner_without_image_fails(tmp_path):
    d = copy_definition(tmp_path)
    edit(d / "runners/linux-agent.yaml", "dockerImage:", "image:")
    assert validate(d).returncode != 0


def test_automation_with_unknown_event_fails(tmp_path):
    d = copy_definition(tmp_path)
    edit(d / "automations/issue-labeled/automation.md", "event: issue_labeled", "event: issue_typo")
    assert validate(d).returncode != 0


def test_automation_repo_outside_repositories_fails(tmp_path):
    d = copy_definition(tmp_path)
    text = (d / "automations/issue-labeled/automation.md").read_text()
    repo = text.split("repos: [", 1)[1].split("]", 1)[0]
    edit(d / "automations/issue-labeled/automation.md", f"repos: [{repo}]", "repos: [someone/elsewhere]")
    r = validate(d)
    assert r.returncode != 0
    assert "someone/elsewhere" in r.stderr


def test_skill_name_must_match_directory(tmp_path):
    d = copy_definition(tmp_path)
    edit(d / "skills/factory-step/SKILL.md", "name: factory-step", "name: other")
    assert validate(d).returncode != 0
