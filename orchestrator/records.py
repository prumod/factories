"""Run records: the JSON that scripts/run-record.sh prints (schemas/run-record.schema.json)."""
from __future__ import annotations

from orchestrator import db
from orchestrator.config import Config
from orchestrator.engine import AGENT_STATES, TERMINAL, WAIT_STATES


def _iso(v) -> str | None:
    return v.isoformat() if v is not None else None


def build(run: dict, cfg: Config | None = None) -> dict:
    steps = db.steps_for_run(run["id"])
    agents, transcripts, evidence = [], [], []
    for s in steps:
        if s["role"]:
            a = {"role": s["role"], "model": s["model"], "models_used": s["models_used"] or [],
                 "state": s["state"], "step_id": s["id"], "status": s["status"]}
            agent = cfg.agent_for_role(s["role"]) if cfg else None
            if agent:
                a["agent"] = agent.name
            agents.append(a)
        transcripts += s["transcripts"] or []
        evidence += s["evidence"] or []
    pr = run["pr"] or {}
    if run["state"] in TERMINAL or (run["state"] == "OPEN_PR" and pr.get("done")):
        status = "done"
    elif run["state"] in WAIT_STATES:
        status = "waiting"
    elif run["state"] == "RECEIVED":
        status = "queued"
    else:
        status = "active" if run["state"] in AGENT_STATES or run["state"] == "OPEN_PR" else "waiting"
    return {
        "run_id": run["id"],
        "issue": run["issue_ref"],
        "ticket": run["ticket"],
        "factory_version": run["factory_version"],
        "status": status,
        "superplane_work_order_id": run["work_order_id"],
        "states": [{"state": s["state"], "at": _iso(s["at"]), "reason": s["reason"], "attempt": s["attempt"]}
                   for s in db.states(run["id"])],
        "agents": agents,
        "plan": run["plan"],
        "verdicts": {"verifier": run["verdict"], "history": run["verdict_history"] or []},
        "fix_attempts": run["fix_attempts"],
        "pr": {"url": pr.get("url"), "number": pr.get("number"), "branch": pr.get("branch"),
               "head_sha": pr.get("head_sha"), "merged_at": pr.get("merged_at"), "ci": pr.get("ci")},
        "steps": [{"id": s["id"], "state": s["state"], "try": s["try"], "status": s["status"],
                   "error": s["error"], "started_at": _iso(s["started_at"]), "finished_at": _iso(s["finished_at"])}
                  for s in steps],
        "transcripts": transcripts,
        "evidence": evidence,
        "notifications": [e["value"] for e in db.effects_for_run(run["id"], "notification")],
        "created_at": _iso(run["created_at"]),
        "updated_at": _iso(run["updated_at"]),
    }
