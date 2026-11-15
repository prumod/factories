"""The core loads any organization's definition from FACTORY_DEFINITION_DIR, and only from it."""
import shutil
from pathlib import Path

from orchestrator import config, gitops

ROOT = Path(__file__).resolve().parent.parent
DEFINITION = ["factory.yaml", "agents", "automations", "runners", "skills", "policies"]
AUTOMATION = "automations/issue-assigned/automation.md"


def copy_definition(tmp_path: Path) -> Path:
    for name in DEFINITION:
        src = ROOT / name
        (shutil.copytree if src.is_dir() else shutil.copy)(src, tmp_path / name)
    return tmp_path


def other_org(tmp_path: Path) -> Path:
    """A copy of this repo's definition rewritten for another organization."""
    d = copy_definition(tmp_path)
    cfg = config.load(str(ROOT))
    flt = cfg.trigger_filter
    owner, name = cfg.target_repo.split("/")
    f = d / "factory.yaml"
    f.write_text(f.read_text().replace(f"owner: {owner}\n    name: {name}", "owner: acme\n    name: api"))
    a = d / AUTOMATION
    text = a.read_text().replace(cfg.target_repo, "acme/api")
    text = text.replace(f"assignees: [{flt['assignees'][0]}]", "assignees: [acme-bot]")
    a.write_text(text.replace(f'labels: ["{flt["labels"][0]}"]', 'labels: ["factory:Acme"]'))
    r = d / "runners/linux-small.yaml"
    r.write_text(r.read_text().replace(f"dockerImage: {cfg.runner('linux-small')['image']}", "dockerImage: acme/agent:1"))
    return d


def test_states_map_to_agents_by_agent_type():
    cfg = config.load(str(ROOT))
    assert {s: cfg.agent_for_state(s).agent_type for s in config.STATE_AGENT} == {
        "TRIAGE": "FOREMAN", "PLAN": "FOREMAN", "IMPLEMENT": "IMPLEMENT", "VERIFY": "REVIEW"}
    assert cfg.agent_for_state("VERIFY").model != cfg.agent_for_state("IMPLEMENT").model
    assert cfg.agent_for_role("coder").agent_type == "IMPLEMENT"
    assert cfg.agent_for_role("verifier").agent_type == "REVIEW"


def test_plan_uses_a_spec_agent_when_the_definition_has_one(tmp_path):
    d = copy_definition(tmp_path)
    (d / "agents/spec").mkdir()
    (d / "agents/spec/agent.md").write_text("---\ndescription: Writes the implementation plan for the scoped deliverable.\nagentType: SPEC\n---\n# Spec\n")
    cfg = config.load(str(d))
    assert cfg.agent_for_state("PLAN").agent_type == "SPEC"
    assert cfg.agent_for_role("planner").name == "spec"


def test_agent_prompt_is_the_body_without_license_comments():
    cfg = config.load(str(ROOT))
    p = cfg.agent_for_state("TRIAGE").prompt
    assert p.startswith("# Foreman")
    assert "<!--" not in p and "agentType" not in p


def test_runner_maps_to_a_sandbox_spec():
    cfg = config.load(str(ROOT))
    spec = cfg.runner(cfg.agent_for_state("IMPLEMENT").runner)
    assert set(spec) == {"image", "cpu", "memory", "setup", "egress"}
    assert spec["memory"].endswith("Gi")


def test_sandbox_egress_is_core_hosts_plus_runner_hosts():
    cfg = config.load(str(ROOT))
    egress = cfg.runner(cfg.default_runner)["egress"]
    assert egress[:len(cfg.egress_allow)] == cfg.egress_allow
    assert set(egress) - set(cfg.egress_allow) == set(cfg.runners[cfg.default_runner]["egress"])
    assert len(egress) == len(set(egress))


def test_trigger_is_issue_assigned_with_three_filters():
    cfg = config.load(str(ROOT))
    assert set(cfg.trigger_filter) == {"repos", "assignees", "labels"}
    assert cfg.target_repo in cfg.trigger_filter["repos"]
    assert cfg.foreman_instruction.strip()


def test_another_organization_needs_no_core_change(tmp_path):
    cfg = config.load(str(other_org(tmp_path)))
    assert cfg.target_repo == "acme/api"
    assert cfg.trigger_filter == {"repos": ["acme/api"], "assignees": ["acme-bot"], "labels": ["factory:Acme"]}
    assert cfg.runner(cfg.default_runner)["image"] == "acme/agent:1"
    assert cfg.definition_dir == str(tmp_path)
    assert cfg.version != config.load(str(ROOT)).version


def test_environment_does_not_change_definition_data(monkeypatch):
    before = config.load(str(ROOT))
    monkeypatch.setenv("FACTORY_TARGET_REPO", "acme/other")
    monkeypatch.setenv("FACTORY_TRIGGER_LABEL", "go")
    after = config.load(str(ROOT))
    assert (after.target_repo, after.trigger_filter) == (before.target_repo, before.trigger_filter)


def test_issue_branch_name():
    assert gitops.issue_branch(12, "Add a palindrome helper!") == "factory/issue-12-add-a-palindrome-helper"
    assert gitops.issue_branch(3, "???") == "factory/issue-3-change"
    assert len(gitops.issue_branch(4, "x" * 200)) <= len("factory/issue-4-") + 40
