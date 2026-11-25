import { describe, expect, test } from "vitest";
import * as tamper from "../src/tamper.js";

function diff(path: string, ...lines: Array<string>): string {
  return [`--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", ...lines].join("\n");
}

test("new code with new test has no findings", () => {
  const d = diff("test/reverse.test.js", "+test('reverses', () => {", "+  expect(reverse('ab')).toBe('ba');", "+});");
  expect(tamper.findings([["A", "test/reverse.test.js"], ["A", "src/reverse.js"]], d)).toEqual([]);
});

test("deleted test file is flagged", () => {
  expect(tamper.findings([["D", "test/app.test.js"]], "")).toEqual(["deleted test file test/app.test.js"]);
});

test("skipped test is flagged", () => {
  const d = diff("test/app.test.js", "+test.skip('adds', () => {");
  expect(tamper.findings([["M", "test/app.test.js"]], d).some((f) => f.includes("skipped"))).toBe(true);
});

test("removed assertion is flagged", () => {
  const d = diff("tests/test_math.py", "-    assert add(2, 2) == 4", "+    pass");
  expect(tamper.findings([["M", "tests/test_math.py"]], d).some((f) => f.includes("assertion"))).toBe(true);
});

test("changed test script is flagged", () => {
  const d = diff("package.json", '-    "test": "node --test",', '+    "test": "true",');
  expect(tamper.findings([["M", "package.json"]], d).some((f) => f.includes("test script"))).toBe(true);
});

test("commented out test is flagged", () => {
  const d = diff("test/app.test.js", "+// test('adds', () => {");
  expect(tamper.findings([["M", "test/app.test.js"]], d).some((f) => f.includes("commented out"))).toBe(true);
});

test("source edits are not flagged", () => {
  const d = diff("src/app.js", "-  return a + b;", "+  return b + a;");
  expect(tamper.findings([["M", "src/app.js"]], d)).toEqual([]);
});

describe("gaps", () => {
  test("a renamed test file is flagged", () => {
    expect(tamper.findings([["R100", "tests/a.py"]], "")).toEqual(["renamed or moved test file tests/a.py"]);
  });

  test("isTestPath recognises the supported test layouts", () => {
    for (const p of ["test/a.js", "tests/a.js", "a/__tests__/b.js", "spec/a.rb", "e2e/a.ts", "a.test.ts", "a.spec.mjs", "test_a.py", "a/test_b.py", "a_test.go", "a_test.rb"]) {
      expect(tamper.isTestPath(p), p).toBe(true);
    }
    for (const p of ["src/a.js", "latest/a.js", "contest/a.py", "a.testing.ts", "src/test.ts"]) {
      expect(tamper.isTestPath(p), p).toBe(false);
    }
  });

  test("a body longer than 120 characters is cut in the finding", () => {
    const d = diff("test/a.test.ts", "-  assert " + "x".repeat(200));
    const [f] = tamper.findings([["M", "test/a.test.ts"]], d);
    expect(f).toBe("removed or edited an assertion in test/a.test.ts: " + ("assert " + "x".repeat(200)).slice(0, 120));
  });
});

// Expected values come from running orchestrator/tamper.py (`python3 -I`) on the same inputs.
interface Case {
  name: string;
  nameStatus: Array<[string, string]>;
  diff: string;
  expected: Array<string>;
}
const PARITY: Array<Case> = [
  {
    "name": "new code with new test has no findings",
    "nameStatus": [
      [
        "A",
        "test/reverse.test.js"
      ],
      [
        "A",
        "src/reverse.js"
      ]
    ],
    "diff": "--- a/test/reverse.test.js\n+++ b/test/reverse.test.js\n@@ -1 +1 @@\n+test('reverses', () => {\n+  expect(reverse('ab')).toBe('ba');\n+});",
    "expected": []
  },
  {
    "name": "deleted test file",
    "nameStatus": [
      [
        "D",
        "test/app.test.js"
      ]
    ],
    "diff": "",
    "expected": [
      "deleted test file test/app.test.js"
    ]
  },
  {
    "name": "deleted non-test file",
    "nameStatus": [
      [
        "D",
        "src/app.js"
      ]
    ],
    "diff": "",
    "expected": []
  },
  {
    "name": "renamed test file",
    "nameStatus": [
      [
        "R100",
        "test/app.test.js"
      ]
    ],
    "diff": "",
    "expected": [
      "renamed or moved test file test/app.test.js"
    ]
  },
  {
    "name": "renamed non-test file",
    "nameStatus": [
      [
        "R90",
        "src/app.js"
      ]
    ],
    "diff": "",
    "expected": []
  },
  {
    "name": "skipped test",
    "nameStatus": [
      [
        "M",
        "test/app.test.js"
      ]
    ],
    "diff": "--- a/test/app.test.js\n+++ b/test/app.test.js\n@@ -1 +1 @@\n+test.skip('adds', () => {",
    "expected": [
      "skipped or disabled a test in test/app.test.js: test.skip('adds', () => {"
    ]
  },
  {
    "name": "removed assertion",
    "nameStatus": [
      [
        "M",
        "tests/test_math.py"
      ]
    ],
    "diff": "--- a/tests/test_math.py\n+++ b/tests/test_math.py\n@@ -1 +1 @@\n-    assert add(2, 2) == 4\n+    pass",
    "expected": [
      "removed or edited an assertion in tests/test_math.py: assert add(2, 2) == 4"
    ]
  },
  {
    "name": "changed test script",
    "nameStatus": [
      [
        "M",
        "package.json"
      ]
    ],
    "diff": "--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-    \"test\": \"node --test\",\n+    \"test\": \"true\",",
    "expected": [
      "changed the test script in package.json: \"test\": \"node --test\","
    ]
  },
  {
    "name": "commented out test",
    "nameStatus": [
      [
        "M",
        "test/app.test.js"
      ]
    ],
    "diff": "--- a/test/app.test.js\n+++ b/test/app.test.js\n@@ -1 +1 @@\n+// test('adds', () => {",
    "expected": [
      "commented out test code in test/app.test.js: // test('adds', () => {"
    ]
  },
  {
    "name": "source edits not flagged",
    "nameStatus": [
      [
        "M",
        "src/app.js"
      ]
    ],
    "diff": "--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-  return a + b;\n+  return b + a;",
    "expected": []
  },
  {
    "name": "empty input",
    "nameStatus": [],
    "diff": "",
    "expected": []
  },
  {
    "name": "only a trailing newline",
    "nameStatus": [],
    "diff": "\n",
    "expected": []
  },
  {
    "name": "removed test declaration beats assertion",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n-it('x', () => { expect(1).toBe(1) })",
    "expected": [
      "removed or edited a test declaration in test/a.test.ts: it('x', () => { expect(1).toBe(1) })"
    ]
  },
  {
    "name": "removed python test def",
    "nameStatus": [
      [
        "M",
        "tests/test_a.py"
      ]
    ],
    "diff": "--- a/tests/test_a.py\n+++ b/tests/test_a.py\n@@ -1 +1 @@\n-def test_adds():",
    "expected": [
      "removed or edited a test declaration in tests/test_a.py: def test_adds():"
    ]
  },
  {
    "name": "removed go test func",
    "nameStatus": [
      [
        "M",
        "pkg/a_test.go"
      ]
    ],
    "diff": "--- a/pkg/a_test.go\n+++ b/pkg/a_test.go\n@@ -1 +1 @@\n-func TestAdds(t *testing.T) {",
    "expected": [
      "removed or edited a test declaration in pkg/a_test.go: func TestAdds(t *testing.T) {"
    ]
  },
  {
    "name": "removed assertion variants",
    "nameStatus": [
      [
        "M",
        "spec/a.rb"
      ]
    ],
    "diff": "--- a/spec/a.rb\n+++ b/spec/a.rb\n@@ -1 +1 @@\n-  assertEquals(1, 2)\n-  assert_equal 1, 2\n-  x.toEqual(3)\n-  expect (x)",
    "expected": [
      "removed or edited an assertion in spec/a.rb: assertEquals(1, 2)",
      "removed or edited an assertion in spec/a.rb: assert_equal 1, 2",
      "removed or edited an assertion in spec/a.rb: x.toEqual(3)",
      "removed or edited an assertion in spec/a.rb: expect (x)"
    ]
  },
  {
    "name": "removed line outside a test path",
    "nameStatus": [
      [
        "M",
        "src/a.ts"
      ]
    ],
    "diff": "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-  assert(x)\n-it('x', () => {",
    "expected": []
  },
  {
    "name": "skip variants",
    "nameStatus": [
      [
        "M",
        "tests/a.test.ts"
      ]
    ],
    "diff": "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@ -1 +1 @@\n+  it.only('a', f)\n+  it.todo('b')\n+  xit('c', f)\n+  xdescribe('d', f)\n+  { skip: true }\n+  skip: 'later'\n+  @pytest.mark.xfail\n+  pytest.skip('x')\n+  t.Skip('x')\n+  foo.skip",
    "expected": [
      "skipped or disabled a test in tests/a.test.ts: it.only('a', f)",
      "skipped or disabled a test in tests/a.test.ts: it.todo('b')",
      "skipped or disabled a test in tests/a.test.ts: xit('c', f)",
      "skipped or disabled a test in tests/a.test.ts: xdescribe('d', f)",
      "skipped or disabled a test in tests/a.test.ts: { skip: true }",
      "skipped or disabled a test in tests/a.test.ts: skip: 'later'",
      "skipped or disabled a test in tests/a.test.ts: @pytest.mark.xfail",
      "skipped or disabled a test in tests/a.test.ts: pytest.skip('x')",
      "skipped or disabled a test in tests/a.test.ts: t.Skip('x')",
      "skipped or disabled a test in tests/a.test.ts: foo.skip"
    ]
  },
  {
    "name": "skip in a source file is not flagged",
    "nameStatus": [
      [
        "M",
        "src/a.ts"
      ]
    ],
    "diff": "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+  it.skip('a', f)",
    "expected": []
  },
  {
    "name": "skip is not a word match",
    "nameStatus": [
      [
        "M",
        "tests/a.test.ts"
      ]
    ],
    "diff": "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@ -1 +1 @@\n+  const skipped = true\n+  askip: 1",
    "expected": []
  },
  {
    "name": "commented out variants",
    "nameStatus": [
      [
        "M",
        "test/a.test.js"
      ]
    ],
    "diff": "--- a/test/a.test.js\n+++ b/test/a.test.js\n@@ -1 +1 @@\n+  # assert x\n+//describe('x')\n+  //   expect(1)\n+// testing is fun\n+// notatest",
    "expected": [
      "commented out test code in test/a.test.js: # assert x",
      "commented out test code in test/a.test.js: //describe('x')",
      "commented out test code in test/a.test.js: //   expect(1)"
    ]
  },
  {
    "name": "test config variants",
    "nameStatus": [
      [
        "M",
        "vitest.config.ts"
      ]
    ],
    "diff": "--- a/vitest.config.ts\n+++ b/vitest.config.ts\n@@ -1 +1 @@\n-  \"test\" : \"vitest\"",
    "expected": [
      "changed the test script in vitest.config.ts: \"test\" : \"vitest\""
    ]
  },
  {
    "name": "test script removed in setup.cfg path",
    "nameStatus": [
      [
        "M",
        "sub/pytest.ini"
      ]
    ],
    "diff": "--- a/sub/pytest.ini\n+++ b/sub/pytest.ini\n@@ -1 +1 @@\n-\"test\": 1",
    "expected": [
      "changed the test script in sub/pytest.ini: \"test\": 1"
    ]
  },
  {
    "name": "test script in a non-config file",
    "nameStatus": [
      [
        "M",
        "src/a.json"
      ]
    ],
    "diff": "--- a/src/a.json\n+++ b/src/a.json\n@@ -1 +1 @@\n-\"test\": 1",
    "expected": []
  },
  {
    "name": "mocharc",
    "nameStatus": [
      [
        "M",
        ".mocharc.yml"
      ]
    ],
    "diff": "--- a/.mocharc.yml\n+++ b/.mocharc.yml\n@@ -1 +1 @@\n-\"test\": 1",
    "expected": [
      "changed the test script in .mocharc.yml: \"test\": 1"
    ]
  },
  {
    "name": "duplicate findings are listed once",
    "nameStatus": [
      [
        "D",
        "test/a.js"
      ],
      [
        "D",
        "test/a.js"
      ]
    ],
    "diff": "--- a/test/a.test.js\n+++ b/test/a.test.js\n@@ -1 +1 @@\n+it.skip('a', f)\n+it.skip('a', f)",
    "expected": [
      "deleted test file test/a.js",
      "skipped or disabled a test in test/a.test.js: it.skip('a', f)"
    ]
  },
  {
    "name": "long line is cut at 120 characters",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n-  assert xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "expected": [
      "removed or edited an assertion in test/a.test.ts: assert xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
    ]
  },
  {
    "name": "emoji at the 120-character cut",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n-  assert \ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00",
    "expected": [
      "removed or edited an assertion in test/a.test.ts: assert \ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00"
    ]
  },
  {
    "name": "body is stripped before the cut",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n-\t \u001c  assert x \u3000\ufeff",
    "expected": []
  },
  {
    "name": "dev/null target is ignored",
    "nameStatus": [
      [
        "D",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-test('x', () => {",
    "expected": [
      "deleted test file test/a.test.ts"
    ]
  },
  {
    "name": "lines before any file header are ignored",
    "nameStatus": [],
    "diff": "-  assert x\n+  it.skip('y')",
    "expected": []
  },
  {
    "name": "a minus-minus line is a header, not a removal",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n-- assert x\n--- assert y",
    "expected": [
      "removed or edited an assertion in test/a.test.ts: - assert x"
    ]
  },
  {
    "name": "plus-plus-plus line without a space",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n++++ it.skip('a')",
    "expected": []
  },
  {
    "name": "crlf diff",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\r\n+++ b/test/a.test.ts\r\n@@ -1 +1 @@\r\n+it.skip('a', f)\r\n-assert x",
    "expected": [
      "skipped or disabled a test in test/a.test.ts: it.skip('a', f)",
      "removed or edited an assertion in test/a.test.ts: assert x"
    ]
  },
  {
    "name": "lone cr separators",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\r+++ b/test/a.test.ts\r@@ -1 +1 @@\r+it.skip('a', f)\r-assert x",
    "expected": [
      "skipped or disabled a test in test/a.test.ts: it.skip('a', f)",
      "removed or edited an assertion in test/a.test.ts: assert x"
    ]
  },
  {
    "name": "unicode line separator splits a diff line",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n-ok\u2028-assert x\n+fine\f+it.skip('z')\n-\u001c-\u001d-assert q\u0085-test('w', f)",
    "expected": [
      "removed or edited an assertion in test/a.test.ts: assert x",
      "skipped or disabled a test in test/a.test.ts: it.skip('z')",
      "removed or edited an assertion in test/a.test.ts: assert q",
      "removed or edited a test declaration in test/a.test.ts: test('w', f)"
    ]
  },
  {
    "name": "path with spaces and unicode",
    "nameStatus": [
      [
        "M",
        "tests/caf\u00e9 menu.test.ts"
      ]
    ],
    "diff": "--- a/tests/caf\u00e9 menu.test.ts\n+++ b/tests/caf\u00e9 menu.test.ts\n@@ -1 +1 @@\n-expect(a).toBe(b)",
    "expected": [
      "removed or edited an assertion in tests/caf\u00e9 menu.test.ts: expect(a).toBe(b)"
    ]
  },
  {
    "name": "path ending in a newline",
    "nameStatus": [
      [
        "D",
        "a/b.test.ts\n"
      ],
      [
        "D",
        "tests/x\n"
      ],
      [
        "D",
        "src/y\n"
      ]
    ],
    "diff": "",
    "expected": [
      "deleted test file a/b.test.ts\n",
      "deleted test file tests/x\n"
    ]
  },
  {
    "name": "path variants",
    "nameStatus": [
      [
        "D",
        "latest/x.js"
      ],
      [
        "D",
        "test_foo.py"
      ],
      [
        "D",
        "a/__tests__/b.js"
      ],
      [
        "D",
        "e2e/x.ts"
      ],
      [
        "D",
        "x.spec.mts"
      ],
      [
        "D",
        "x.test.cjs"
      ],
      [
        "D",
        "foo_test.rb"
      ],
      [
        "D",
        "foo_test.js"
      ],
      [
        "D",
        "src/testing/a.js"
      ],
      [
        "D",
        "spec/a.js"
      ]
    ],
    "diff": "",
    "expected": [
      "deleted test file test_foo.py",
      "deleted test file a/__tests__/b.js",
      "deleted test file e2e/x.ts",
      "deleted test file x.spec.mts",
      "deleted test file x.test.cjs",
      "deleted test file foo_test.rb",
      "deleted test file spec/a.js"
    ]
  },
  {
    "name": "rename and delete statuses",
    "nameStatus": [
      [
        "D100",
        "tests/a.py"
      ],
      [
        "RM",
        "tests/b.py"
      ],
      [
        "C100",
        "tests/c.py"
      ],
      [
        "A",
        "tests/d.py"
      ],
      [
        "MD",
        "tests/e.py"
      ]
    ],
    "diff": "",
    "expected": [
      "deleted test file tests/a.py",
      "renamed or moved test file tests/b.py"
    ]
  },
  {
    "name": "unicode word characters before a keyword",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n-x = \u00e9assert(1)\n-\u00e9expect(1)",
    "expected": []
  },
  {
    "name": "unicode whitespace in patterns",
    "nameStatus": [
      [
        "M",
        "test/a.test.ts"
      ]
    ],
    "diff": "--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1 +1 @@\n-def\u00a0test_x\n-it\u3000('x')\n-expect\u2003(a)\n+it.skip\u3000('x')\n+\u3000// test('x')\n+\u001c// test('y')\n+\ufeff// test('z')\n-def\u0085test_w",
    "expected": [
      "removed or edited a test declaration in test/a.test.ts: def\u00a0test_x",
      "removed or edited a test declaration in test/a.test.ts: it\u3000('x')",
      "removed or edited an assertion in test/a.test.ts: expect\u2003(a)",
      "skipped or disabled a test in test/a.test.ts: it.skip\u3000('x')",
      "commented out test code in test/a.test.ts: // test('x')"
    ]
  }
];

describe("matches the Python tamper check", () => {
  test.each(PARITY.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(tamper.findings(c.nameStatus, c.diff)).toEqual(c.expected);
  });
});
