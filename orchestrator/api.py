"""HTTP API: health for compose, and the step endpoints SuperPlane's factory apps call."""
from __future__ import annotations

import hmac
import json
import logging
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from orchestrator import db

log = logging.getLogger("factory.api")


def serve(engine, step_token_value: str, ready, port: int = 8080) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code: int, body: dict) -> None:
            data = json.dumps(body, default=str).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self) -> bool:
            given = self.headers.get("X-Factory-Step-Token", "")
            return hmac.compare_digest(given.encode(), step_token_value.encode())

        def do_GET(self):  # noqa: N802
            u = urlsplit(self.path)
            qs = {k: v[0] for k, v in parse_qs(u.query).items()}
            if u.path.startswith("/api/") and not ready.is_set():
                return self._send(503, {"error": "factory is starting"})
            if u.path == "/healthz":
                try:
                    db.one("SELECT 1 AS ok")
                except Exception as e:  # noqa: BLE001
                    return self._send(503, {"ok": False, "error": type(e).__name__})
                return self._send(200 if ready.is_set() else 503, {"ok": ready.is_set()})
            if u.path == "/api/steps/status":
                if not self._authorized():
                    return self._send(401, {"error": "unauthorized"})
                code, body = engine.step_status(qs.get("work_order_id", ""), qs.get("state", ""))
                return self._send(code, body)
            self._send(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            u = urlsplit(self.path)
            # Until recovery has finished, a start could claim a step that recover() then
            # marks interrupted; SuperPlane's app retries the call.
            if not ready.is_set():
                return self._send(503, {"error": "factory is starting"})
            if u.path == "/api/steps/start":
                if not self._authorized():
                    return self._send(401, {"error": "unauthorized"})
                length = int(self.headers.get("Content-Length") or 0)
                try:
                    body = json.loads(self.rfile.read(length) or b"{}")
                except json.JSONDecodeError:
                    return self._send(400, {"error": "invalid JSON"})
                code, out = engine.start_from_superplane(body.get("work_order_id", ""), body.get("state", ""))
                return self._send(code, out)
            self._send(404, {"error": "not found"})

        def log_message(self, fmt, *args):
            log.debug("api: " + fmt, *args)

    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    return server
