"""Factory command line.

  python -m orchestrator.cli serve
  python -m orchestrator.cli run-record --issue OWNER/REPO#N
  python -m orchestrator.cli sandbox-exec -- CMD...
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import shlex
import sys
import threading

from orchestrator import config, db

# Where SuperPlane step apps call the factory back: its compose service (deploy/docker-compose.yml).
INTERNAL_URL = "http://factory:8080"


def _secret_file(name: str) -> str:
    return os.path.join(os.environ.get("FACTORY_SECRETS_DIR", "/run/factory-secrets"), name)


def _read(path: str) -> str:
    with open(path) as f:
        return f.read().strip()


def sandboxes():
    from orchestrator.opensandbox import OpenSandbox
    return OpenSandbox(config.env("OPENSANDBOX_URL", "http://opensandbox:8090"), _read(_secret_file("opensandbox-api-key")),
                       tools_volume=os.environ.get("FACTORY_TOOLS_VOLUME"))


def cmd_serve(args) -> int:
    from adapters.github import GitHub, GitHubIntake
    from adapters.notify import NullNotifier, SlackNotifier
    from orchestrator import api
    from orchestrator.engine import Engine
    from orchestrator.redact import Redactor
    from orchestrator.steps import Ctx
    from orchestrator.superplane import SuperPlane

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    log = logging.getLogger("factory")
    if os.environ.get("ANTHROPIC_API_KEY"):
        log.error("ANTHROPIC_API_KEY is set; the factory runs Claude only on the subscription token. Refusing to start.")
        return 2
    cfg = config.load()
    os.environ.update(cfg.git_author_env)  # orchestrator-side commits (evidence branch)
    db.migrate()
    gh = GitHub(config.env("FACTORY_GITHUB_TOKEN"))
    hook = os.environ.get("FACTORY_SLACK_WEBHOOK_URL", "")
    sp = SuperPlane(cfg, config.env("SUPERPLANE_URL", "http://superplane:8000"), _secret_file("superplane-owner-password"),
                    INTERNAL_URL, _secret_file("factory-step-token"))
    triggers = [(t["name"], t["filter"]["assignees"], t["filter"]["labels"]) for t in cfg.issue_triggers()]
    ctx = Ctx(cfg=cfg, gh=gh, intake=GitHubIntake(gh, cfg.target_repo, triggers), sandboxes=sandboxes(),
              redactor=Redactor(), notifier=SlackNotifier(hook) if hook else NullNotifier(), superplane=sp)
    engine = Engine(ctx)
    ready = threading.Event()
    server = api.serve(engine, _read(_secret_file("factory-step-token")), ready)
    threading.Thread(target=server.serve_forever, name="api", daemon=True).start()
    log.info("factory %s for %s (issue_assigned automations: %s)", cfg.version, cfg.target_repo,
             ", ".join(f"{n} labels {l}" for n, _, l in triggers))
    sp.bootstrap()
    engine.recover()
    ready.set()
    engine.loop()
    return 0


def cmd_run_record(args) -> int:
    from orchestrator import records
    run = db.run_for_issue(args.issue)
    if not run:
        print(f"no run for {args.issue}", file=sys.stderr)
        return 3
    print(json.dumps(records.build(run, config.load()), indent=2, default=str))
    return 0


def cmd_sandbox_exec(args) -> int:
    """Run CMD in a fresh sandbox with the agent image, user and egress policy."""
    from orchestrator.opensandbox import SANDBOX_HOME
    cfg = config.load()
    sb_cfg = cfg.runner(cfg.default_runner)  # the same sandbox spec agent steps get
    uid, gid = cfg.sandbox_user
    client = sandboxes()
    sid = client.create(image=sb_cfg["image"], env={}, metadata={"factory": "1", "factory-run": "sandbox-exec"},
                        egress_allow=sb_cfg["egress"], cpu=sb_cfg["cpu"], memory=sb_cfg["memory"], timeout_s=900,
                        uid=uid, gid=gid, home=SANDBOX_HOME)
    try:
        r = client.run(sid, shlex.join(args.command), uid=uid, gid=gid, cwd="/workspace", timeout_s=600)
    finally:
        client.delete(sid)
    sys.stdout.write(r.stdout)
    sys.stderr.write(r.stderr)
    return r.exit_code


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="factory")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve")
    rr = sub.add_parser("run-record")
    rr.add_argument("--issue", required=True)
    se = sub.add_parser("sandbox-exec")
    se.add_argument("command", nargs=argparse.REMAINDER)
    args = p.parse_args(argv)
    if args.cmd == "sandbox-exec":
        if args.command and args.command[0] == "--":
            args.command = args.command[1:]
        if not args.command:
            p.error("sandbox-exec needs a command after --")
    return {"serve": cmd_serve, "run-record": cmd_run_record, "sandbox-exec": cmd_sandbox_exec}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
