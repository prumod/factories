import json

from orchestrator import claude


def test_command_runs_headless_with_model_and_no_api_key():
    cmd = claude.command("do it", "claude-sonnet-5-5")
    assert cmd.startswith("unset ANTHROPIC_API_KEY;")
    assert "--model claude-sonnet-5-5" in cmd
    assert "--output-format stream-json" in cmd
    assert "--bare" not in cmd


def test_env_carries_only_the_oauth_token():
    e = claude.env("value")
    assert e["CLAUDE_CODE_OAUTH_TOKEN"] == "value"
    assert "ANTHROPIC_API_KEY" not in e


def test_models_used_and_final_result():
    lines = [
        {"type": "system", "subtype": "init", "model": "claude-opus-5-5"},
        {"type": "assistant", "message": {"model": "claude-opus-5-5", "content": []}},
        "not json",
        {"type": "result", "is_error": False, "modelUsage": {"claude-opus-5-5": {}, "claude-haiku-5-5": {}}},
    ]
    transcript = "\n".join(x if isinstance(x, str) else json.dumps(x) for x in lines)
    assert claude.models_used(transcript) == ["claude-haiku-5-5", "claude-opus-5-5"]
    assert claude.final_result(transcript)["is_error"] is False
    assert claude.final_result("") is None


def test_prompt_is_the_agent_body_plus_the_step_contract():
    p = claude.prompt("# Foreman\nScope the issue.", "triage", "## Automation\nA label was added.")
    assert p.startswith("# Foreman\nScope the issue.")
    assert "SUPERPLANE_RESULT_FILE" in p
    assert "/workspace/schemas/triage.result.schema.json" in p
    assert p.endswith("## Automation\nA label was added.")
