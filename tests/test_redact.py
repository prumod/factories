from orchestrator.redact import REDACTED, Redactor


def test_env_values_and_patterns_are_redacted(monkeypatch):
    oauth = "oauth-value-" + "x" * 24
    gh = "gho_" + "A1b2" * 8
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", oauth)
    monkeypatch.delenv("FACTORY_GITHUB_TOKEN", raising=False)
    r = Redactor()
    out = r.text(f"token={oauth} other={gh} keep=this")
    assert oauth not in out
    assert gh not in out
    assert out.count(REDACTED) == 2
    assert "keep=this" in out


def test_short_env_values_are_ignored(monkeypatch):
    monkeypatch.setenv("FACTORY_GITHUB_TOKEN", "abc")
    assert Redactor().text("abc def") == "abc def"


def test_bytes_redaction(monkeypatch):
    value = "y" * 32
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", value)
    assert value.encode() not in Redactor().bytes(f"a {value} b".encode())
