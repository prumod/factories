from orchestrator import tamper


def diff(path: str, *lines: str) -> str:
    return "\n".join([f"--- a/{path}", f"+++ b/{path}", "@@ -1 +1 @@", *lines])


def test_new_code_with_new_test_has_no_findings():
    d = diff("test/reverse.test.js", "+test('reverses', () => {", "+  expect(reverse('ab')).toBe('ba');", "+});")
    assert tamper.findings([("A", "test/reverse.test.js"), ("A", "src/reverse.js")], d) == []


def test_deleted_test_file_is_flagged():
    out = tamper.findings([("D", "test/app.test.js")], "")
    assert out == ["deleted test file test/app.test.js"]


def test_skipped_test_is_flagged():
    d = diff("test/app.test.js", "+test.skip('adds', () => {")
    assert any("skipped" in f for f in tamper.findings([("M", "test/app.test.js")], d))


def test_removed_assertion_is_flagged():
    d = diff("tests/test_math.py", "-    assert add(2, 2) == 4", "+    pass")
    assert any("assertion" in f for f in tamper.findings([("M", "tests/test_math.py")], d))


def test_changed_test_script_is_flagged():
    d = diff("package.json", '-    "test": "node --test",', '+    "test": "true",')
    assert any("test script" in f for f in tamper.findings([("M", "package.json")], d))


def test_commented_out_test_is_flagged():
    d = diff("test/app.test.js", "+// test('adds', () => {")
    assert any("commented out" in f for f in tamper.findings([("M", "test/app.test.js")], d))


def test_source_edits_are_not_flagged():
    d = diff("src/app.js", "-  return a + b;", "+  return b + a;")
    assert tamper.findings([("M", "src/app.js")], d) == []
