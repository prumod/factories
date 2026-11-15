"""The core loads any organization's definition from FACTORY_DEFINITION_DIR."""
import shutil
from pathlib import Path

from orchestrator import config, gitops

ROOT = Path(__file__).resolve().parent.parent
DEFINITION = ["factory.yaml", "agents", "automations", "runners", "skills", "policies"]


def other_org(tmp_path: Path) -> Path:
    """A copy of this repo's definition rewritten for another organization."""
    for name in DEFINITION:
        src = ROOT / name
        (shutil.copytree if src.is_dir() else shutil.copy)(src, tmp_path / name)
    cfg = config.load(str(ROOT))
    old_repo = cfg.target_repo
    owner, name = old_repo.split("/")
    for f in [tmp_path / "factory.yaml", tmp_path / "automations/issue-labeled/automation.md"]:
        text = f.read_text().replace(f"owner: {owner}\n    name: {name}", "owner: acme\n    name: api")
        f.write_text(text.replace(old_repo, "acme/api").replace("labels: [factory]", "labels: [factory-ready]"))
    (tmp_path / "runners/linux-agent.yaml").write_text(
        (tmp_path / "runners/linux-agent.yaml").read_text().replace(cfg.runner("linux-agent")["image"], "acme/agent:1"))
    return tmp_path


def test_states_map_to_agents_by_agent_type(monkeypatch):
    monkeypatch.delenv("FACTORY_TARGET_REPO", raising=False)
    cfg = config.load(str(ROOT))
    assert {s: cfg.agent_for_state(s).agent_type for s in config.STATE_AGENT} == {
        "TRIAGE": "FOREMAN", "PLAN": "SPEC", "IMPLEMENT": "IMPLEMENT", "VERIFY": "REVIEW"}
    assert cfg.agent_for_state("VERIFY").model != cfg.agent_for_state("IMPLEMENT").model
    assert cfg.agent_for_role("coder").agent_type == "IMPLEMENT"
    assert cfg.agent_for_role("verifier").agent_type == "REVIEW"


def test_agent_prompt_is_the_body_without_license_comments():
    cfg = config.load(str(ROOT))
    p = cfg.agent_for_state("TRIAGE").prompt
    assert p.startswith("# Foreman")
    assert "<!--" not in p and "agentType" not in p


def test_runner_maps_to_a_sandbox_spec():
    cfg = config.load(str(ROOT))
    spec = cfg.runner(cfg.agent_for_state("IMPLEMENT").runner)
    assert set(spec) == {"image", "cpu", "memory", "setup"}
    assert spec["memory"].endswith("Gi")


def test_another_organization_needs_no_core_change(tmp_path, monkeypatch):
    monkeypatch.delenv("FACTORY_TARGET_REPO", raising=False)
    monkeypatch.delenv("FACTORY_TRIGGER_LABEL", raising=False)
    cfg = config.load(str(other_org(tmp_path)))
    assert cfg.target_repo == "acme/api"
    assert cfg.trigger_label == "factory-ready"
    assert cfg.runner(cfg.default_runner)["image"] == "acme/agent:1"
    assert cfg.definition_dir == str(tmp_path)
    assert cfg.version != config.load(str(ROOT)).version


def test_environment_overrides_target_and_label(monkeypatch):
    monkeypatch.setenv("FACTORY_TARGET_REPO", "acme/other")
    monkeypatch.setenv("FACTORY_TRIGGER_LABEL", "go")
    cfg = config.load(str(ROOT))
    assert (cfg.target_repo, cfg.trigger_label) == ("acme/other", "go")


def test_issue_branch_name():
    assert gitops.issue_branch(12, "Add a palindrome helper!") == "factory/issue-12-add-a-palindrome-helper"
    assert gitops.issue_branch(3, "???") == "factory/issue-3-change"
    assert len(gitops.issue_branch(4, "x" * 200)) <= len("factory/issue-4-") + 40
