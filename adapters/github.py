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


def assigned_with_label(events: list[dict], assignees: set[str], labels: set[str]) -> bool:
    """The issue_assigned trigger: was the issue assigned to a login in `assignees` (by a
    person, not a bot) at a moment when it already carried a label in `labels`?

    events: the issue's timeline from GET /repos/{repo}/issues/{n}/events, oldest first.
    """
    present: set[str] = set()
    for ev in events:
        kind = ev.get("event")
        name = (ev.get("label") or {}).get("name")
        if kind == "labeled" and name:
            present.add(name)
        elif kind == "unlabeled" and name:
            present.discard(name)
        elif kind == "assigned":
            who = (ev.get("assignee") or {}).get("login")
            by_bot = (ev.get("actor") or {}).get("type") == "Bot"
            if who in assignees and not by_bot and present & labels:
                return True
    return False


class GitHubIntake:
    """IntakeAdapter for GitHub Issues on one repository. Each trigger is an automation's
    issue_assigned trigger, (name, assignees, labels), whose filters combine with AND.
    An issue is handled by the first trigger, in the order given, that it matches."""

    def __init__(self, gh: GitHub, repo: str, triggers: list[tuple[str, list[str], list[str]]]):
        self.gh, self.repo = gh, repo
        self.triggers = [(name, set(assignees), set(labels)) for name, assignees, labels in triggers]
        self._qualified: set[tuple[int, str]] = set()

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

    def poll(self) -> list[tuple[str, dict]]:
        """(automation, ticket) for each open issue, oldest first, that a login in a trigger's
        `assignees` was assigned to while the issue already carried a label in that trigger's
        `labels`, and that still carries one of them."""
        out: dict[int, tuple[str, dict]] = {}
        for name, assignees, labels in self.triggers:
            found: dict[int, dict] = {}
            for login in sorted(assignees):
                for issue in self.gh.paged(f"/repos/{self.repo}/issues",
                                           {"state": "open", "assignee": login, "sort": "created", "direction": "asc"}):
                    if "pull_request" in issue or not {lbl["name"] for lbl in issue.get("labels", [])} & labels:
                        continue
                    found[issue["number"]] = issue
            for number in sorted(found):
                if number in out:
                    continue
                if (number, name) not in self._qualified:
                    events = self.gh.paged(f"/repos/{self.repo}/issues/{number}/events")
                    if not assigned_with_label(events, assignees, labels):
                        continue
                    self._qualified.add((number, name))
                out[number] = (name, self._ticket(found[number], []))
        return [out[n] for n in sorted(out)]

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
