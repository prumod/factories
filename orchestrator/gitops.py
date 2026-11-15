"""Git operations on the orchestrator side: the push broker.

Agents never receive the GitHub token. The orchestrator clones the target repo,
hands the sandbox a tarball, takes the agent's commits back as a git bundle, checks
them against policy, and is the only writer to GitHub. It pushes only to branches
under the configured prefix, never to the base branch, and refuses changes to
protected paths.
"""
from __future__ import annotations

import base64
import fnmatch
import io
import os
import re
import shutil
import subprocess
import tarfile
import tempfile

from orchestrator.config import DATA_DIR

class PolicyError(RuntimeError):
    pass


class GitError(RuntimeError):
    pass


def _env() -> dict:
    token = os.environ.get("FACTORY_GITHUB_TOKEN", "")
    basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
    e = dict(os.environ)
    e.update({
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader",
        "GIT_CONFIG_VALUE_0": f"AUTHORIZATION: basic {basic}",
    })
    return e


def git(repo: str, *args: str, check: bool = True) -> str:
    p = subprocess.run(["git", "-C", repo, *args], env=_env(), capture_output=True, text=True, timeout=600)
    if check and p.returncode != 0:
        # git never echoes the extraheader; keep stderr short anyway.
        raise GitError(f"git {args[0]} failed ({p.returncode}): {p.stderr.strip()[-400:]}")
    return p.stdout.strip()


BRANCH_PREFIX = "factory/"


def issue_branch(number: int, title: str) -> str:
    """factory/issue-<n>-<slug>: the only branches the push broker writes (plus their -evidence twins)."""
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:40].rstrip("-") or "change"
    return f"{BRANCH_PREFIX}issue-{int(number)}-{slug}"


class Workspace:
    """The orchestrator's clone of the target repo for one run."""

    def __init__(self, run_id: str, repo: str, base_branch: str, branch: str, protected: list[str]):
        self.run_id, self.repo, self.base = run_id, repo, base_branch
        self.branch = branch
        if not self.branch.startswith(BRANCH_PREFIX) or self.branch == base_branch:
            raise PolicyError(f"refusing branch {self.branch}")
        self.prefix = BRANCH_PREFIX
        self.protected = protected
        self.path = os.path.join(DATA_DIR, "runs", run_id, "repo")

    def sync(self) -> None:
        if not os.path.isdir(os.path.join(self.path, ".git")):
            shutil.rmtree(self.path, ignore_errors=True)
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            p = subprocess.run(["git", "clone", "--quiet", "--no-tags", f"https://github.com/{self.repo}.git", self.path],
                               env=_env(), capture_output=True, text=True, timeout=600)
            if p.returncode != 0:
                raise GitError(f"git clone failed: {p.stderr.strip()[-400:]}")
        git(self.path, "fetch", "--quiet", "--prune", "origin")

    def remote_branch_sha(self) -> str | None:
        out = git(self.path, "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{self.branch}", check=False)
        return out or None

    def base_sha(self) -> str:
        return git(self.path, "rev-parse", f"refs/remotes/origin/{self.base}")

    def checkout_work_branch(self) -> str:
        """Check out the run branch (continuing earlier attempts) or start it from base."""
        self.sync()
        start = self.remote_branch_sha() or self.base_sha()
        git(self.path, "checkout", "--quiet", "--force", "-B", self.branch, start)
        git(self.path, "clean", "-fdxq")
        return start

    def checkout(self, sha: str) -> None:
        self.sync()
        git(self.path, "checkout", "--quiet", "--force", "--detach", sha)
        git(self.path, "clean", "-fdxq")

    def tarball(self) -> bytes:
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            tar.add(self.path, arcname=".")
        return buf.getvalue()

    def apply_bundle(self, bundle: bytes, start_sha: str) -> str:
        """Fetch the agent's commits from a bundle; return the new head SHA."""
        with tempfile.NamedTemporaryFile(suffix=".bundle", delete=False) as f:
            f.write(bundle)
            path = f.name
        try:
            git(self.path, "fetch", "--quiet", path, "HEAD")
            head = git(self.path, "rev-parse", "FETCH_HEAD")
        finally:
            os.unlink(path)
        if subprocess.run(["git", "-C", self.path, "merge-base", "--is-ancestor", start_sha, head]).returncode != 0:
            raise PolicyError("agent commits do not build on the run branch")
        git(self.path, "checkout", "--quiet", "--force", "-B", self.branch, head)
        return head

    def merge_base(self, head: str) -> str:
        return git(self.path, "merge-base", f"refs/remotes/origin/{self.base}", head)

    def name_status(self, base: str, head: str) -> list[tuple[str, str]]:
        out = git(self.path, "diff", "--name-status", "-M", f"{base}..{head}")
        pairs = []
        for line in out.splitlines():
            parts = line.split("\t")
            pairs.append((parts[0], parts[-1]))
            if parts[0].startswith("R") and len(parts) == 3:
                pairs.append(("D" + parts[0][1:], parts[1]))
        return pairs

    def diff(self, base: str, head: str) -> str:
        return git(self.path, "diff", "-U0", f"{base}..{head}")

    def protected_violations(self, head: str) -> list[str]:
        files = [p for _, p in self.name_status(self.merge_base(head), head)]
        return sorted({f for f in files for pat in self.protected if fnmatch.fnmatch(f, pat)})

    def push(self, head: str) -> None:
        bad = self.protected_violations(head)
        if bad:
            raise PolicyError(f"change touches protected paths: {', '.join(bad)}")
        ref = f"refs/heads/{self.branch}"
        if not self.branch.startswith(self.prefix):
            raise PolicyError(f"refusing to push outside {self.prefix}")
        git(self.path, "push", "--quiet", "--force", "origin", f"{head}:{ref}")

    def push_evidence(self, files: dict[str, bytes]) -> str | None:
        """Publish evidence files on an orphan branch; return the branch name."""
        if not files:
            return None
        branch = f"{self.branch}-evidence"
        if not branch.startswith(self.prefix):
            raise PolicyError("evidence branch outside prefix")
        with tempfile.TemporaryDirectory() as d:
            subprocess.run(["git", "init", "--quiet", "-b", "evidence", d], check=True, capture_output=True)
            for name, data in files.items():
                p = os.path.join(d, name)
                os.makedirs(os.path.dirname(p), exist_ok=True)
                with open(p, "wb") as f:
                    f.write(data)
            git(d, "add", "-A")
            git(d, "commit", "--quiet", "-m", f"Evidence for factory run {self.run_id}")
            git(d, "push", "--quiet", "--force", f"https://github.com/{self.repo}.git", f"HEAD:refs/heads/{branch}")
        return branch
