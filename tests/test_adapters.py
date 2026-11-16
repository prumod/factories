import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from adapters.github import split_ref
from adapters.intake import marker, marker_key
from adapters.notify import SlackNotifier


def test_marker_round_trip():
    body = f"Question for you\n\n{marker('needs-info:run-1')}"
    assert marker_key(body) == "needs-info:run-1"
    assert marker_key("no marker") is None


def test_split_ref():
    assert split_ref("prumod/factory-test#12") == ("prumod/factory-test", 12)
    with pytest.raises(ValueError):
        split_ref("not-a-ref")


def test_slack_payload_names_the_run():
    received = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            received.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=server.handle_request, daemon=True)
    t.start()
    SlackNotifier(f"http://127.0.0.1:{server.server_port}/slack").notify(
        "ESCALATED", "run-42", "o/r#1", "https://example.invalid/1", "needs a human")
    t.join(5)
    server.server_close()
    assert received and "run-42" in json.dumps(received[0])


from adapters.github import GitHubIntake, assigned_with_label  # noqa: E402

LABELS, ASSIGNEES = {"factory:Acme"}, {"acme-bot"}


def ev(kind, **kw):
    e = {"event": kind, "actor": {"type": kw.pop("actor_type", "User")}}
    if "label" in kw:
        e["label"] = {"name": kw.pop("label")}
    if "assignee" in kw:
        e["assignee"] = {"login": kw.pop("assignee")}
    return e


def test_label_then_assign_triggers():
    assert assigned_with_label([ev("labeled", label="factory:Acme"), ev("assigned", assignee="acme-bot")],
                               ASSIGNEES, LABELS)


def test_assign_before_label_does_not_trigger():
    assert not assigned_with_label([ev("assigned", assignee="acme-bot"), ev("labeled", label="factory:Acme")],
                                   ASSIGNEES, LABELS)


def test_filters_combine_with_and():
    assert not assigned_with_label([ev("labeled", label="other"), ev("assigned", assignee="acme-bot")],
                                   ASSIGNEES, LABELS)
    assert not assigned_with_label([ev("labeled", label="factory:Acme"), ev("assigned", assignee="someone")],
                                   ASSIGNEES, LABELS)
    assert not assigned_with_label([ev("labeled", label="factory:Acme"), ev("unlabeled", label="factory:Acme"),
                                    ev("assigned", assignee="acme-bot")], ASSIGNEES, LABELS)


def test_assignment_by_a_bot_does_not_trigger():
    assert not assigned_with_label([ev("labeled", label="factory:Acme"),
                                    ev("assigned", assignee="acme-bot", actor_type="Bot")], ASSIGNEES, LABELS)


class FakeGitHub:
    def __init__(self, issues, events):
        self.issues, self.events, self.calls = issues, events, []

    def paged(self, path, params=None):
        self.calls.append((path, params))
        if path.endswith("/events"):
            return self.events[int(path.split("/")[-2])]
        return [i for i in self.issues if params and params.get("assignee") in i["assignees"]]


def issue(n, labels, assignees):
    return {"number": n, "title": f"t{n}", "body": "", "html_url": f"https://example.test/{n}", "state": "open",
            "created_at": "2026-01-01T00:00:00Z", "user": {"login": "author"},
            "labels": [{"name": x} for x in labels], "assignees": assignees}


def test_intake_polls_only_the_configured_repo_and_qualifying_issues():
    gh = FakeGitHub(
        [issue(1, ["factory:Acme"], ["acme-bot"]), issue(2, ["other"], ["acme-bot"]),
         issue(3, ["factory:Acme"], ["acme-bot"])],
        {1: [ev("labeled", label="factory:Acme"), ev("assigned", assignee="acme-bot")],
         3: [ev("assigned", assignee="acme-bot"), ev("labeled", label="factory:Acme")]})
    tickets = GitHubIntake(gh, "acme/api", [("route", ["acme-bot"], ["factory:Acme"])]).poll()
    assert [(a, t["ref"]) for a, t in tickets] == [("route", "acme/api#1")]
    assert all(path.startswith("/repos/acme/api/") for path, _ in gh.calls)


def test_each_issue_goes_to_the_first_trigger_whose_label_it_carries():
    gh = FakeGitHub(
        [issue(1, ["bug"], ["acme-bot"]), issue(2, ["feature"], ["acme-bot"]), issue(3, ["bug", "feature"], ["acme-bot"])],
        {n: [ev("labeled", label=lbl), ev("assigned", assignee="acme-bot")] for n, lbl in ((1, "bug"), (2, "feature"), (3, "bug"))}
        | {3: [ev("labeled", label="bug"), ev("labeled", label="feature"), ev("assigned", assignee="acme-bot")]})
    intake = GitHubIntake(gh, "acme/api", [("bug", ["acme-bot"], ["bug"]), ("feature", ["acme-bot"], ["feature"])])
    assert [(a, t["number"]) for a, t in intake.poll()] == [("bug", 1), ("feature", 2), ("bug", 3)]
