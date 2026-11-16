"""Every step is dispatched through SuperPlane: there is no other step driver."""
import sys
import types
from types import SimpleNamespace

if "psycopg" not in sys.modules:  # the host may lack the DB driver; the engine logic does not need it here
    try:
        import psycopg  # noqa: F401
    except ImportError:
        fake = types.ModuleType("psycopg")
        fake.Connection = object
        sys.modules["psycopg"] = fake
        for sub, attrs in {"rows": {"dict_row": None}, "types": {}, "types.json": {"Jsonb": dict}}.items():
            m = types.ModuleType(f"psycopg.{sub}")
            m.__dict__.update(attrs)
            sys.modules[f"psycopg.{sub}"] = m

import inspect  # noqa: E402

from orchestrator import config, engine  # noqa: E402


class StubSuperPlane:
    def __init__(self):
        self.work_orders, self.dispatched = [], []

    def create_work_order(self, title, body):
        self.work_orders.append((title, body))
        return f"wo-{len(self.work_orders)}"

    def dispatch(self, wo, state):
        self.dispatched.append((wo, state))


def make_engine(monkeypatch):
    writes = []
    monkeypatch.setattr(engine.db, "update_run", lambda rid, **kw: writes.append(("run", rid, kw)))
    monkeypatch.setattr(engine.db, "q", lambda sql, *a: writes.append(("q", sql, a)))
    monkeypatch.setattr(engine.db, "claim_step", lambda sid: (_ for _ in ()).throw(AssertionError("no direct start")))
    sp = StubSuperPlane()
    return engine.Engine(SimpleNamespace(cfg=config.load(), superplane=sp)), sp, writes


def run_row():
    return {"id": "r1", "state": "TRIAGE", "work_order_id": None,
            "ticket": {"ref": "acme/api#1", "title": "t", "url": "https://example.test/1", "body": "b"}}


def test_dispatch_creates_the_work_order_and_starts_the_states_line(monkeypatch):
    eng, sp, writes = make_engine(monkeypatch)
    run = run_row()
    eng.dispatch(run, {"id": "s1"})
    assert sp.dispatched == [("wo-1", "TRIAGE")]
    assert ("run", "r1", {"work_order_id": "wo-1"}) in writes
    assert any(w[0] == "q" and "dispatched" in w[1] and w[2] == ("s1",) for w in writes)
    eng.dispatch(run, {"id": "s1"})  # the work order is reused
    assert len(sp.work_orders) == 1 and sp.dispatched[-1] == ("wo-1", "TRIAGE")


def test_failed_work_order_dispatches_nothing(monkeypatch):
    eng, sp, writes = make_engine(monkeypatch)
    sp.create_work_order = lambda *a: (_ for _ in ()).throw(RuntimeError("down"))
    eng.dispatch(run_row(), {"id": "s1"})
    assert sp.dispatched == [] and writes == []


def test_engine_has_one_step_driver():
    assert list(inspect.signature(engine.Engine).parameters) == ["ctx"]


def test_invalidated_verdict_verifies_the_new_head_within_the_fix_budget(monkeypatch):
    eng, _, _ = make_engine(monkeypatch)
    moves, escalations = [], []
    monkeypatch.setattr(eng, "move", lambda run, state, reason, attempt=None, **f: moves.append((state, f)))
    monkeypatch.setattr(eng, "escalate", lambda run, reason: escalations.append(reason))
    limit = eng.ctx.cfg.limit("max_fix_attempts")
    out = {"invalidated": True, "remote_sha": "new", "reason": "verdict is for old, branch head is new"}
    eng.reverify_or_escalate({"id": "r1", "fix_attempts": 0}, out)
    assert moves == [("VERIFY", {"head_sha": "new", "fix_attempts": 1})]
    eng.reverify_or_escalate({"id": "r1", "fix_attempts": limit}, out)
    assert len(moves) == 1 and len(escalations) == 1


def test_deleted_branch_goes_back_to_implement(monkeypatch):
    eng, _, _ = make_engine(monkeypatch)
    fixes = []
    monkeypatch.setattr(eng, "fix_or_escalate", lambda run, fb, reason: fixes.append(fb["source"]))
    eng.reverify_or_escalate({"id": "r1", "fix_attempts": 0}, {"invalidated": True, "remote_sha": None, "reason": "gone"})
    assert fixes == ["open_pr"]


def test_comments_and_notices_are_redacted(monkeypatch):
    eng, _, _ = make_engine(monkeypatch)
    posted, sent = [], []
    eng.ctx.redactor = SimpleNamespace(text=lambda s: s.replace("tok-secret", "[REDACTED]"))
    eng.ctx.intake = SimpleNamespace(comment=lambda ref, key, body: posted.append(body))
    eng.ctx.notifier = SimpleNamespace(notify=lambda *a: sent.append(a[-1]))
    monkeypatch.setattr(engine.db, "effect", lambda k: None)
    monkeypatch.setattr(engine.db, "record_effect", lambda *a: None)
    run = {"id": "r1", "issue_ref": "acme/api#1", "ticket": {"url": "u"}}
    eng.comment(run, "k", "question: tok-secret?")
    eng.notify(run, eng.ctx.cfg.notify_events[0], "found tok-secret")
    assert posted == ["question: [REDACTED]?"] and sent == ["found [REDACTED]"]
