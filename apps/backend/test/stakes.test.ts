import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import * as config from "../src/config.js";
import { copyDefinition, validate, write } from "./helpers.js";

/** A definition copy with the given files under stakes/. */
function withStakes(files: Record<string, string>): string {
  const d = copyDefinition();
  mkdirSync(join(d, "stakes"));
  for (const [name, text] of Object.entries(files)) write(join(d, "stakes", name), text);
  return d;
}

const RUN_STAKE = "---\ncheck:\n  run: ./scripts/no-any.sh\nsuspended: false\n---\nNever use `any`.\n";
const CRITERION_STAKE = "---\ncheck: Every new function has a doc comment.\nsuspended: true\n---\nDocument every new function.\n";

describe("stakes: loading", () => {
  test("a stake file loads, its file name without extension is its identity", () => {
    const cfg = config.load(withStakes({ "no-any.md": RUN_STAKE, "docs.md": CRITERION_STAKE }));
    expect([...cfg.stakes.keys()].sort()).toEqual(["docs", "no-any"]);
    expect(cfg.stakes.get("no-any")).toEqual({
      name: "no-any",
      check: { run: "./scripts/no-any.sh" },
      suspended: false,
      rule: "Never use `any`.",
    });
    expect(cfg.stakes.get("docs")).toMatchObject({ check: "Every new function has a doc comment.", suspended: true });
  });

  test("a definition without a stakes directory has no stakes", () => {
    expect(config.load(copyDefinition()).stakes.size).toBe(0);
  });

  test("a malformed stake stops the load and names the file", () => {
    const d = withStakes({ "bad.md": "---\ncheck: ''\nsuspended: no\n---\nRule.\n" });
    expect(() => config.load(d)).toThrow(/stakes\/bad\.md/);
  });
});

describe("stakes: validation", () => {
  test("valid stakes pass", () => {
    const r = validate(withStakes({ "no-any.md": RUN_STAKE, "docs.md": CRITERION_STAKE }));
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stdout).toContain("stakes/no-any.md (stake.schema.json)");
  });

  const BAD: [string, string, string][] = [
    ["no front matter", "Just a rule.\n", "missing YAML front matter"],
    ["empty body", "---\ncheck: x\nsuspended: false\n---\n  \n", "body is empty"],
    ["missing check", "---\nsuspended: false\n---\nRule.\n", "'check' is a required property"],
    ["missing suspended", "---\ncheck: x\n---\nRule.\n", "'suspended' is a required property"],
    ["empty criterion", "---\ncheck: ''\nsuspended: false\n---\nRule.\n", "check"],
    ["empty command", "---\ncheck:\n  run: ''\nsuspended: false\n---\nRule.\n", "check"],
    ["wrong check type", "---\ncheck: 3\nsuspended: false\n---\nRule.\n", "check"],
    ["non-boolean suspended", "---\ncheck: x\nsuspended: soon\n---\nRule.\n", "suspended"],
    ["unknown key", "---\ncheck: x\nsuspended: false\nease: 2\n---\nRule.\n", "additional property 'ease'"],
  ];
  test.each(BAD)("%s fails and names the file", (_n, text, msg) => {
    const r = validate(withStakes({ "bad.md": text }));
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("INVALID stakes/bad.md: ");
    expect(r.stderr).toContain(msg);
  });

  test("a non-Markdown file in stakes/ fails", () => {
    const r = validate(withStakes({ "notes.txt": "x" }));
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("stakes/notes.txt: not a stake");
  });
});
