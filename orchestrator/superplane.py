"""SuperPlane Community Edition: bootstrap and the calls the factory makes.

Every run is a SuperPlane work order. Each state step is one factory line whose
single runApp step is a factory app rendered from step-app.canvas.yaml. The app calls
back into the factory's step API, so the step runs, and is recorded, as a
SuperPlane execution.
"""
from __future__ import annotations

import base64
import logging
import os
import time

import httpx
import yaml

from orchestrator import db
from orchestrator.config import Config

log = logging.getLogger("factory.superplane")

# One SuperPlane line per state that has a step; each runs the step app rendered for that state.
LINES = {"TRIAGE": "triage", "PLAN": "plan", "IMPLEMENT": "implement", "VERIFY": "verify", "OPEN_PR": "open-pr"}
STEP_APP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "step-app.canvas.yaml")
WAIT_INTERVAL_S = 120  # the app's status poll interval (see step-app.canvas.yaml)

OWNER_EMAIL = "factory-owner@example.com"
FACTORY_KEY = "FAC"


class SuperPlaneError(RuntimeError):
    pass


class SuperPlane:
    def __init__(self, cfg: Config, base_url: str, owner_password_file: str, factory_url: str, step_token_file: str):
        self.cfg = cfg
        self.base_url = base_url.rstrip("/")
        self.owner_password_file = owner_password_file
        self.factory_url = factory_url
        self.step_token_file = step_token_file
        self.http = httpx.Client(base_url=self.base_url, timeout=httpx.Timeout(60.0, connect=10.0))
        self.org_id: str | None = None
        self.factory_id: str | None = None
        self.lines: dict[str, str] = {}

    # ---- plumbing ----

    def _secret(self, path: str) -> str:
        with open(path) as f:
            return f.read().strip()

    def _call(self, method: str, path: str, ok=(200, 201), **kw):
        headers = kw.pop("headers", {})
        if self.org_id:
            headers["x-organization-id"] = self.org_id
        for attempt in range(3):
            try:
                r = self.http.request(method, path, headers=headers, **kw)
            except httpx.TransportError as e:
                if attempt == 2:
                    raise SuperPlaneError(f"{method} {path}: {type(e).__name__}") from None
                time.sleep(3)
                continue
            if r.status_code == 401 and attempt < 2:
                self.login()
                continue
            if r.status_code not in ok:
                raise SuperPlaneError(f"{method} {path}: HTTP {r.status_code}: {r.text[:400]}")
            return r.json() if r.content and r.headers.get("content-type", "").startswith("application/json") else None
        raise SuperPlaneError(f"{method} {path}: unauthorized")

    def wait_healthy(self, timeout_s: int = 600) -> None:
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            try:
                if self.http.get("/health").status_code == 200:
                    return
            except httpx.TransportError:
                pass
            time.sleep(3)
        raise SuperPlaneError("SuperPlane did not become healthy")

    def login(self) -> None:
        r = self.http.post("/login", data={"email": OWNER_EMAIL, "password": self._secret(self.owner_password_file)},
                           follow_redirects=False)
        if r.status_code >= 400:
            raise SuperPlaneError(f"login: HTTP {r.status_code}")
        if not self.http.cookies:
            raise SuperPlaneError("login returned no session cookie")

    # ---- bootstrap ----

    def bootstrap(self) -> None:
        self.wait_healthy()
        status = self.http.get("/api/v1/setup-owner/status").json().get("status")
        if status == "required":
            r = self.http.post("/api/v1/setup-owner", json={
                "email": OWNER_EMAIL, "first_name": "Factory", "last_name": "Owner",
                "password": self._secret(self.owner_password_file), "share_owner_identity": False,
            })
            if r.status_code != 200:
                raise SuperPlaneError(f"setup-owner: HTTP {r.status_code}: {r.text[:300]}")
            log.info("SuperPlane owner account created")
        self.login()
        # Close the owner wizard (license, SMTP and fleet steps are optional for this install).
        self.http.patch("/api/v1/setup-owner/progress", json={"step": ""})

        orgs = self._call("GET", "/admin/api/organizations")
        orgs = (orgs.get("items") or orgs.get("organizations") or []) if isinstance(orgs, dict) else orgs
        if not orgs:
            raise SuperPlaneError("no SuperPlane organization found")
        self.org_id = orgs[0]["id"]
        self._call("POST", f"/admin/api/organizations/{self.org_id}/experimental-features/factories", ok=(200, 201, 204, 409))
        log.info("SuperPlane experimental feature 'factories' enabled for organization %s", self.org_id)

        factories = self._call("GET", "/api/v1/factories").get("factories", [])
        # One factory per deployment, found by its fixed key. It keeps the definition name it
        # was created with (SuperPlane CE cannot rename a factory); a reset recreates it.
        mine = [f for f in factories if f.get("key") == FACTORY_KEY]
        if mine:
            factory = mine[0]
        else:
            factory = self._call("POST", "/api/v1/factories", json={
                "name": self.cfg.name, "description": self.cfg.description[:500],
                "key": FACTORY_KEY})["factory"]
        self.factory_id = factory["id"]
        existing_lines = {ln["name"]: ln for ln in self._call("GET", f"/api/v1/factories/{self.factory_id}")["factory"].get("lines", [])}
        canvases = {c["name"]: c for c in self._call("GET", "/api/v1/canvases").get("canvases", [])}

        for state, name in LINES.items():
            line = {"name": name, "state": state}
            known = existing_lines.get(line["name"], {}).get("steps") or [{}]
            canvas_id = self._ensure_app(line, canvases, ((known[0].get("app") or {}).get("app")))
            steps = [{"type": "runApp", "app": {"app": canvas_id, "entrypoint": "on-run"}, "maxParallelism": 10}]
            if line["name"] in existing_lines:
                self._call("PATCH", f"/api/v1/factories/{self.factory_id}/lines/{existing_lines[line['name']]['id']}",
                           json={"name": line["name"], "steps": steps})
            else:
                self._call("POST", f"/api/v1/factories/{self.factory_id}/lines", json={"name": line["name"], "steps": steps})
            self.lines[line["state"]] = line["name"]
        db.record_effect("superplane:bootstrap:" + self.cfg.version, "-", "superplane",
                         {"org_id": self.org_id, "factory_id": self.factory_id, "lines": self.lines})
        log.info("SuperPlane factory %s ready with lines %s", self.factory_id, sorted(self.lines.values()))

    def _ensure_app(self, line: dict, canvases: dict, known_id: str | None) -> str:
        """Create or update the line's app. Factory apps are not listed by GET /canvases,
        so an existing app is found through the line that runs it."""
        text = render_step_app(line["state"], line["name"], self.cfg.timeout_s(line["state"]))
        text = text.replace("${FACTORY_URL}", self.factory_url).replace("${FACTORY_STEP_TOKEN}", self._secret(self.step_token_file))
        name = yaml.safe_load(text)["metadata"]["name"]
        if known_id:
            cid = known_id
        elif name in canvases:
            cid = canvases[name]["id"]
        else:
            cid = self._call("POST", "/api/v1/canvases", json={"name": name, "description": f"Factory {line['state']} step",
                                                                 "factoryId": self.factory_id})["canvas"]["metadata"]["id"]
        self._call("PUT", f"/api/v1/canvases/{cid}/staging", json={
            "operations": [{"path": "canvas.yaml", "content": base64.b64encode(text.encode()).decode()}]})
        self._call("POST", f"/api/v1/canvases/{cid}/staging/commit", json={"commitMessage": f"factory {self.cfg.version}"},
                   ok=(200, 201, 400, 409))
        return cid

    # ---- work orders ----

    def _orders(self) -> str:
        return f"/api/v1/factories/{self.factory_id}/orders"

    def create_work_order(self, title: str, description: str) -> str:
        r = self._call("POST", self._orders(), json={"title": title, "description": description})
        return r["order"]["id"]

    def dispatch(self, order_id: str, state: str) -> None:
        self._call("PATCH", f"{self._orders()}/{order_id}/dispatch",
                   json={"lineName": self.lines[state], "replaceActive": True})

    def comment(self, order_id: str, body: str) -> None:
        self._call("POST", f"{self._orders()}/{order_id}/comments", json={"body": body})

    def artifact(self, order_id: str, kind: str, data: dict) -> None:
        self._call("POST", f"{self._orders()}/{order_id}/artifacts", json={"type": f"TYPE_{kind.upper()}", "data": data})

    def pull_request(self, order_id: str, repo: str, number: int, url: str, title: str) -> None:
        self._call("POST", f"/api/v1/factories/{self.factory_id}/prs", json={
            "workOrderId": order_id, "provider": "PROVIDER_GITHUB", "externalId": str(number), "repository": repo,
            "number": str(number), "url": url, "title": title, "state": "STATE_OPEN"}, ok=(200, 201, 409))

    def close(self, order_id: str, result: str) -> None:
        self._call("PATCH", f"{self._orders()}/{order_id}/close",
                   json={"result": f"RESULT_{result.upper()}"}, ok=(200, 400, 409))


def render_step_app(state: str, line: str, timeout_s: int) -> str:
    """The step app for one state. The wait step polls long enough to outlast the state's timeout."""
    with open(STEP_APP) as f:
        text = f.read()
    attempts = max(20, -(-timeout_s // WAIT_INTERVAL_S) + 10)
    return text.replace("${STATE}", state).replace("${LINE}", line).replace("${WAIT_ATTEMPTS}", str(attempts))
