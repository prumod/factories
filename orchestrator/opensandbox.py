"""OpenSandbox client: one fresh sandbox per agent step, destroyed afterwards.

Uses the lifecycle API (server) and the execd API (inside the sandbox, reached
through the server proxy). Specs: OpenSandbox specs/sandbox-lifecycle.yml and
specs/execd-api.yaml, release-1.2.0.
"""
from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

log = logging.getLogger("factory.sandbox")
EXECD_PORT = 44772
# The factory's own agent tools (Claude Code, the screenshot helper, git, curl), mounted
# read-only into every sandbox on top of whatever image the runner names. Last on PATH,
# so the runner image's own tools win.
TOOLS_DIR = "/opt/factory-tools"
SANDBOX_HOME = "/home/agent"
SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:" + TOOLS_DIR + "/bin"


class SandboxError(RuntimeError):
    pass


@dataclass
class CommandResult:
    exit_code: int
    stdout: str
    stderr: str


class OpenSandbox:
    def __init__(self, base_url: str, api_key: str, tools_volume: str | None = None):
        self.base_url = base_url.rstrip("/")
        self.tools_volume = tools_volume
        self._api = httpx.Client(
            base_url=self.base_url + "/v1",
            headers={"OPEN-SANDBOX-API-KEY": api_key},
            timeout=httpx.Timeout(60.0, connect=10.0),
        )

    # ---- lifecycle ----

    def create(self, *, image: str, env: dict, metadata: dict, egress_allow: list[str],
               cpu: str, memory: str, timeout_s: int, uid: int, gid: int, home: str) -> str:
        # The container's own user (root in most images) only prepares the directories
        # the non-root sandbox user writes; every command then runs as uid:gid.
        prepare = (f"mkdir -p /workspace {home} && chown {int(uid)}:{int(gid)} /workspace {home} || true; "
                   "exec tail -f /dev/null")
        body = {
            "image": {"uri": image},
            "entrypoint": ["sh", "-c", prepare],
            "timeout": max(60, int(timeout_s)),
            "resourceLimits": {"cpu": cpu, "memory": memory},
            "env": {"PATH": SANDBOX_PATH, "HOME": home, **env},
            "metadata": metadata,
            "networkPolicy": {
                "defaultAction": "deny",
                "egress": [{"action": "allow", "target": host} for host in egress_allow],
            },
        }
        if self.tools_volume:
            body["volumes"] = [{"name": "factory-tools", "mountPath": TOOLS_DIR, "readOnly": True,
                                "pvc": {"claimName": self.tools_volume, "createIfNotExists": False}}]
        r = self._api.post("/sandboxes", json=body)
        if r.status_code not in (200, 201, 202):
            raise SandboxError(f"create sandbox: HTTP {r.status_code}: {r.text[:500]}")
        sid = r.json()["id"]
        self._wait_running(sid)
        return sid

    def _wait_running(self, sid: str, timeout_s: int = 300) -> None:
        deadline = time.time() + timeout_s
        state = "?"
        while time.time() < deadline:
            r = self._api.get(f"/sandboxes/{sid}")
            if r.status_code == 200:
                status = r.json().get("status", {})
                state = status.get("state", "?")
                if state == "Running":
                    break
                if state in ("Failed", "Terminated", "Stopped"):
                    raise SandboxError(f"sandbox {sid} {state}: {status.get('reason')} {status.get('message')}")
            time.sleep(2)
        else:
            raise SandboxError(f"sandbox {sid} not running after {timeout_s}s (state {state})")
        # execd answers once the sandbox is ready for commands.
        while time.time() < deadline:
            try:
                if self._execd(sid).get("/ping").status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            time.sleep(2)
        raise SandboxError(f"sandbox {sid}: execd did not answer within {timeout_s}s")

    def delete(self, sid: str) -> None:
        try:
            r = self._api.delete(f"/sandboxes/{sid}")
            if r.status_code not in (200, 202, 204, 404):
                log.warning("delete sandbox %s: HTTP %s", sid, r.status_code)
        except httpx.HTTPError as e:
            log.warning("delete sandbox %s: %s", sid, type(e).__name__)

    def list(self) -> list[dict]:
        out, page = [], 1
        while True:
            r = self._api.get("/sandboxes", params={"page": page, "pageSize": 100})
            if r.status_code != 200:
                raise SandboxError(f"list sandboxes: HTTP {r.status_code}")
            data = r.json()
            items = data.get("items", [])
            out.extend(items)
            if not data.get("pagination", {}).get("hasNextPage"):
                return out
            page += 1

    # ---- execd ----

    def _execd(self, sid: str) -> httpx.Client:
        r = self._api.get(f"/sandboxes/{sid}/endpoints/{EXECD_PORT}", params={"use_server_proxy": "true"})
        if r.status_code != 200:
            raise SandboxError(f"execd endpoint for {sid}: HTTP {r.status_code}: {r.text[:300]}")
        ep = r.json()
        # The proxy URL names the server by the host it saw; keep our own base URL
        # and take only the path, so this works from any container on the network.
        endpoint = ep["endpoint"]
        path = urlsplit(endpoint if "://" in endpoint else "http://" + endpoint).path
        return httpx.Client(base_url=self.base_url + path, headers=ep.get("headers") or {},
                            timeout=httpx.Timeout(60.0, connect=10.0))

    def run(self, sid: str, command: str, *, uid: int, gid: int, envs: dict | None = None,
            cwd: str = "/workspace", timeout_s: int = 600) -> CommandResult:
        body = {"command": command, "cwd": cwd, "background": False, "timeout": int(timeout_s * 1000),
                "uid": uid, "gid": gid, "envs": envs or {}}
        out, err, code = [], [], None
        with self._execd(sid) as c:
            with c.stream("POST", "/command", json=body,
                          timeout=httpx.Timeout(timeout_s + 120, connect=10.0)) as r:
                if r.status_code != 200:
                    r.read()
                    raise SandboxError(f"run command: HTTP {r.status_code}: {r.text[:300]}")
                for line in r.iter_lines():
                    line = line.strip()
                    if line.startswith("data:"):
                        line = line[5:].strip()
                    if not line or not line.startswith("{"):
                        continue
                    try:
                        ev = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    t = ev.get("type")
                    if t == "stdout":
                        out.append(ev.get("text", ""))
                    elif t == "stderr":
                        err.append(ev.get("text", ""))
                    elif t == "error":
                        e = ev.get("error") or {}
                        code = e.get("exit_code")
                        if code is None:
                            try:
                                code = int(e.get("evalue", ""))
                            except ValueError:
                                err.append(f"{e.get('ename', 'error')}: {e.get('evalue', '')}\n")
                                code = 127
                    elif t == "execution_complete":
                        if code is None:
                            code = ev.get("exit_code", 0)
        if code is None:
            raise SandboxError("command stream ended without completion event")
        return CommandResult(int(code), "".join(out), "".join(err))

    def upload(self, sid: str, path: str, data: bytes, mode: int = 644) -> None:
        meta = json.dumps({"path": path, "mode": mode})
        files = [("metadata", ("metadata", meta, "application/json")),
                 ("file", ("file", data, "application/octet-stream"))]
        with self._execd(sid) as c:
            r = c.post("/files/upload", files=files, timeout=httpx.Timeout(600, connect=10.0))
        if r.status_code != 200:
            raise SandboxError(f"upload {path}: HTTP {r.status_code}: {r.text[:300]}")

    def download(self, sid: str, path: str) -> bytes | None:
        with self._execd(sid) as c:
            r = c.get("/files/download", params={"path": path}, timeout=httpx.Timeout(600, connect=10.0))
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            raise SandboxError(f"download {path}: HTTP {r.status_code}: {r.text[:300]}")
        return r.content
