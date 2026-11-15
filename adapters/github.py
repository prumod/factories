"""GitHub REST client and the GitHub IntakeAdapter."""
from __future__ import annotations

import time

import httpx

from adapters.intake import marker, marker_key

API = "https://api.github.com"


class GitHub:
    """Minimal GitHub REST client. The token never appears in logs or errors."""

    def __init__(self, token: str, timeout: float = 30.0):
        self._client = httpx.Client(
            base_url=API,
            timeout=timeout,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "factory-orchestrator",
            },
        )

    def request(self, method: str, path: str, **kw) -> httpx.Response:
        for attempt in range(4):
            try:
                r = self._client.request(method, path, **kw)
            except httpx.TransportError as e:
                if attempt == 3:
                    raise GitHubError(f"{method} {path}: {type(e).__name__}") from None
                time.sleep(2 ** attempt)
                continue
            if r.status_code in (502, 503, 504) or (r.status_code == 403 and "rate limit" in r.text.lower()):
                time.sleep(2 ** attempt * 5)
                continue
            return r
        return r

    def json(self, method: str, path: str, ok=(200, 201), **kw):
        r = self.request(method, path, **kw)
        if r.status_code not in ok:
            raise GitHubError(f"{method} {path}: HTTP {r.status_code}: {r.text[:300]}")
        return r.json() if r.content else None

    def paged(self, path: str, params: dict | None = None, limit: int = 1000) -> list:
        out, page = [], 1
        while len(out) < limit:
            items = self.json("GET", path, params={**(params or {}), "per_page": 100, "page": page})
            out.extend(items)
            if len(items) < 100:
                break
            page += 1
        return out


class GitHubError(RuntimeError):
    pass


def split_ref(ref: str) -> tuple[str, int]:
    repo, num = ref.rsplit("#", 1)
    return repo, int(num)


class GitHubIntake:
    """IntakeAdapter for GitHub Issues on one repository."""

    def __init__(self, gh: GitHub, repo: str, label: str):
        self.gh, self.repo, self.label = gh, repo, label

    def _ticket(self, issue: dict, comments: list[dict]) -> dict:
        return {
            "source": "github",
            "ref": f"{self.repo}#{issue['number']}",
            "repo": self.repo,
            "number": issue["number"],
            "title": issue["title"],
            "body": issue.get("body") or "",
            "url": issue["html_url"],
            "author": (issue.get("user") or {}).get("login", ""),
            "labels": [lbl["name"] for lbl in issue.get("labels", [])],
            "state": issue["state"],
            "created_at": issue["created_at"],
            "comments": [
                {
                    "id": c["id"],
                    "author": (c.get("user") or {}).get("login", ""),
                    "body": c.get("body") or "",
                    "created_at": c["created_at"],
                    "from_factory": marker_key(c.get("body") or "") is not None,
                }
                for c in comments
            ],
        }

    def _comments(self, number: int) -> list[dict]:
        return self.gh.paged(f"/repos/{self.repo}/issues/{number}/comments")

    def poll(self) -> list[dict]:
        issues = self.gh.paged(
            f"/repos/{self.repo}/issues",
            {"state": "open", "labels": self.label, "sort": "created", "direction": "asc"},
        )
        issues = [i for i in issues if "pull_request" not in i]
        return [self._ticket(i, []) for i in issues]

    def get(self, ref: str) -> dict:
        repo, number = split_ref(ref)
        issue = self.gh.json("GET", f"/repos/{repo}/issues/{number}")
        return self._ticket(issue, self._comments(number))

    def comment(self, ref: str, key: str, body: str) -> str:
        repo, number = split_ref(ref)
        for c in self._comments(number):
            if marker_key(c.get("body") or "") == key:
                return c["html_url"]
        c = self.gh.json("POST", f"/repos/{repo}/issues/{number}/comments", json={"body": f"{body}\n\n{marker(key)}"})
        return c["html_url"]

    def close(self, ref: str, reason: str) -> None:
        repo, number = split_ref(ref)
        self.gh.json("PATCH", f"/repos/{repo}/issues/{number}", json={"state": "closed", "state_reason": reason})
