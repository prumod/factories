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
