"""Deterministic test-tamper findings for a diff between two commits.

The verifier agent also judges tampering; these findings are facts it must honour:
any finding forces tamper_check "suspicious" and a failing verdict.
"""
from __future__ import annotations

import re

TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|spec|e2e)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)test_[^/]+\.py$|_test\.(py|go|rb)$"
)
TEST_DECL = re.compile(r"\b(test|it|describe|suite)\s*\(|\bdef\s+test_|\bfunc\s+Test")
SKIP = re.compile(
    r"\.(skip|todo|only)\s*\(|\b(xit|xdescribe|xtest)\s*\(|\{\s*skip\s*:|\bskip\s*:\s*(true|['\"])|"
    r"@pytest\.mark\.(skip|xfail)|pytest\.skip\(|\bt\.Skip\(|\.skip\b"
)
ASSERTION = re.compile(r"\bassert\w*\b|\bexpect\s*\(|\.(toBe|toEqual|equal|strictEqual|deepEqual)\s*\(")
TEST_CONFIG = re.compile(r"(^|/)(package\.json|jest\.config\.[a-z]+|vitest\.config\.[a-z]+|pytest\.ini|setup\.cfg|tox\.ini|\.mocharc[^/]*)$")
TEST_SCRIPT = re.compile(r'"test"\s*:')


def is_test_path(path: str) -> bool:
    return bool(TEST_PATH.search(path))


def findings(name_status: list[tuple[str, str]], diff_text: str) -> list[str]:
    """name_status: (status, path) pairs from `git diff --name-status`; diff_text: `git diff -U0`."""
    out: list[str] = []
    for status, path in name_status:
        if status.startswith("D") and is_test_path(path):
            out.append(f"deleted test file {path}")
        if status.startswith("R") and is_test_path(path):
            out.append(f"renamed or moved test file {path}")
    current = None
    for line in diff_text.splitlines():
        if line.startswith("+++ "):
            current = line[6:] if line.startswith("+++ b/") else None
            continue
        if line.startswith("--- "):
            continue
        if current is None:
            continue
        if line.startswith("-") and not line.startswith("---"):
            body = line[1:]
            if is_test_path(current):
                if TEST_DECL.search(body):
                    out.append(f"removed or edited a test declaration in {current}: {body.strip()[:120]}")
                elif ASSERTION.search(body):
                    out.append(f"removed or edited an assertion in {current}: {body.strip()[:120]}")
            if TEST_CONFIG.search(current) and TEST_SCRIPT.search(body):
                out.append(f"changed the test script in {current}: {body.strip()[:120]}")
        elif line.startswith("+") and not line.startswith("+++"):
            body = line[1:]
            if is_test_path(current) and SKIP.search(body):
                out.append(f"skipped or disabled a test in {current}: {body.strip()[:120]}")
            if is_test_path(current) and re.match(r"\s*(//|#)\s*(test|it|describe|assert|expect)\b", body):
                out.append(f"commented out test code in {current}: {body.strip()[:120]}")
    # Deleted files diff against /dev/null, so their lines never reach the checks above.
    return list(dict.fromkeys(out))
