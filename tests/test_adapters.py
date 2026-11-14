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
