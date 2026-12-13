import { describe, expect, it } from "vitest";
import {
  Callout,
  ChecksTable,
  Evidence,
  FixAttempt,
  Frontmatter,
  IssueRef,
  Plan,
  ProtectedPaths,
  RunRef,
  StepProtocol,
  TestCommand,
  TestOutput,
  Verdict,
} from "../src/components.js";
import { render } from "../src/template.js";

describe("Callout", () => {
  it("prints a GitHub alert with a quoted body and an optional bold title", () => {
    const out = render(
      <Callout type="important" title="High-risk plan">
        Touch only src/a.ts.
      </Callout>,
    );
    expect(out).toBe("> [!IMPORTANT]\n> **High-risk plan**\n> Touch only src/a.ts.");
  });

  it("quotes every line of a multi-line body", () => {
    const out = render(<Callout type="warning">{"line one\nline two"}</Callout>);
    expect(out).toBe("> [!WARNING]\n> line one\n> line two");
  });

  it("renders nothing when the body is empty", () => {
    expect(render(<Callout type="note">{false}</Callout>)).toBe("");
  });
});

describe("Frontmatter", () => {
  it("prints the data as YAML between fences", () => {
    const out = render(() => <Frontmatter data={{ description: "Implements: the plan", workerRole: "IMPLEMENT" }} />);
    expect(out).toBe('---\ndescription: "Implements: the plan"\nworkerRole: IMPLEMENT\n---');
  });

  it("renders nothing for empty data", () => {
    expect(render(() => <Frontmatter data={{}} />)).toBe("");
  });

  it("goes before the body", () => {
    const out = render(() => (
      <>
        <Frontmatter data={{ a: 1 }} />
        <p>Hello</p>
      </>
    ));
    expect(out).toBe("---\na: 1\n---\n\nHello");
  });

  it("moves to the top when it is written after other content", () => {
    const out = render(() => (
      <>
        <p>Hello</p>
        <Frontmatter data={{ a: 1 }} />
      </>
    ));
    expect(out).toBe("---\na: 1\n---\n\nHello");
  });

  it("throws when a template has two", () => {
    const template = () => (
      <>
        <Frontmatter data={{ a: 1 }} />
        <Frontmatter data={{ b: 2 }} />
      </>
    );
    expect(() => render(template)).toThrow("only one Frontmatter");
  });
});

describe("FixAttempt", () => {
  it("renders nothing on the first attempt", () => {
    expect(render(() => <FixAttempt attempt={0} of={3} feedback={null} />)).toBe("");
  });

  it("names the attempt, the rejected commit and the failed checks", () => {
    const feedback = {
      source: "verifier",
      verdict: {
        commit_sha: "a91c2e0",
        checks: [
          { name: "tests pass", result: "pass", detail: "48 passed" },
          { name: "csv quoting", result: "fail", detail: '"Smith, J" split into two columns' },
        ],
      },
    };
    const out = render(() => <FixAttempt attempt={2} of={3} feedback={feedback} />);
    expect(out).toBe(
      [
        "## Fix attempt 2 of 3",
        "",
        "The verifier rejected commit `a91c2e0`. Failed checks:",
        "",
        '- csv quoting: "Smith, J" split into two columns',
        "",
        "Full feedback: /workspace/.factory/feedback.json",
      ].join("\n"),
    );
  });

  it("prints a failed check without a detail as its name alone", () => {
    const feedback = {
      source: "verifier",
      verdict: { commit_sha: "abc", checks: [{ name: "lint", result: "fail", detail: null }] },
    };
    const out = render(() => <FixAttempt attempt={1} of={2} feedback={feedback} />);
    expect(out).toContain("\n\n- lint\n\n");
  });

  it("states the reason when the implementer itself failed", () => {
    const feedback = { source: "implement", reason: "tests fail", implement: { x: 1 } };
    const out = render(() => <FixAttempt attempt={1} of={2} feedback={feedback} />);
    expect(out).toBe(
      "## Fix attempt 1 of 2\n\nThe previous attempt failed: tests fail\n\nFull feedback: /workspace/.factory/feedback.json",
    );
  });

  it("states the reason a route sent the change back, from the field the engine writes", () => {
    const feedback = {
      source: "route",
      from: "approve-plan",
      route: "implement",
      reason: "the operator approves the plan",
    };
    const out = render(() => <FixAttempt attempt={1} of={2} feedback={feedback} />);
    expect(out).toBe(
      "## Fix attempt 1 of 2\n\nThe previous attempt failed: the operator approves the plan\n\nFull feedback: /workspace/.factory/feedback.json",
    );
  });

  it("says CI failed when the pull request's CI failed", () => {
    const feedback = { source: "ci", checks: [{ name: "build", conclusion: "failure" }] };
    const out = render(() => <FixAttempt attempt={1} of={2} feedback={feedback} />);
    expect(out).toBe(
      "## Fix attempt 1 of 2\n\nCI failed on the pull request.\n\nFull feedback: /workspace/.factory/feedback.json",
    );
  });
});

describe("Plan", () => {
  const plan = {
    summary: "Add CSV export.",
    steps: ["Add toCsv", "Add the button"],
    files: ["src/csv.ts", "src/Page.tsx"],
    risk: "low",
  };

  it("prints the summary, numbered steps, files and risk", () => {
    expect(render(() => <Plan plan={plan} />)).toBe(
      "Add CSV export.\n\n1. Add toCsv\n2. Add the button\n\nFiles: src/csv.ts, src/Page.tsx\n\nRisk: low",
    );
  });

  it("leaves out the files line when no file is named", () => {
    expect(render(() => <Plan plan={{ ...plan, files: [] }} />)).toBe(
      "Add CSV export.\n\n1. Add toCsv\n2. Add the button\n\nRisk: low",
    );
  });

  it("renders nothing before there is a plan", () => {
    expect(render(() => <Plan plan={null} />)).toBe("");
  });
});

describe("Verdict", () => {
  const verdict = {
    verdict: "fail",
    commit_sha: "abc",
    tamper_check: "pass",
    summary: "Quoting is wrong.",
    checks: [
      { name: "csv quoting", result: "fail", detail: "split on comma" },
      { name: "tests pass", result: "pass" },
    ],
  };

  it("prints the verdict line, the summary and one line per check", () => {
    expect(render(() => <Verdict verdict={verdict} />)).toBe(
      "**fail** on `abc` (tamper_check: pass)\n\nQuoting is wrong.\n\n- csv quoting: fail split on comma\n- tests pass: pass",
    );
  });

  it("renders nothing before there is a verdict", () => {
    expect(render(() => <Verdict verdict={null} />)).toBe("");
  });
});

describe("Plan with a risk reason", () => {
  it("adds the reason after the risk when asked", () => {
    const plan = { summary: "S", steps: ["a"], files: [], risk: "high", risk_reason: "touches auth" };
    expect(render(() => <Plan plan={plan} withRiskReason />)).toBe("S\n\n1. a\n\nRisk: high. touches auth");
  });

  it("prints no reason when there is none", () => {
    const plan = { summary: "S", steps: ["a"], files: [], risk: "low" };
    expect(render(() => <Plan plan={plan} withRiskReason />)).toBe("S\n\n1. a\n\nRisk: low");
  });
});

describe("ChecksTable", () => {
  const checks = [
    { name: "a", result: "pass", detail: "x|y" },
    { name: "b", result: "fail", detail: null },
  ];

  it("prints one row per check and keeps a detail's pipes from splitting the cell", () => {
    expect(render(() => <ChecksTable checks={checks} />)).toBe(
      "| Check | Result | Detail |\n|---|---|---|\n| a | pass | x/y |\n| b | fail |  |",
    );
  });

  it("cuts a long detail to 200 characters", () => {
    const out = render(() => <ChecksTable checks={[{ name: "a", result: "fail", detail: "z".repeat(300) }]} />);
    expect(out.split("\n")[2]).toBe(`| a | fail | ${"z".repeat(200)} |`);
  });

  it("escapes a name's pipes and keeps a multi-line detail in its row", () => {
    const out = render(() => <ChecksTable checks={[{ name: "a | b", result: "fail", detail: "x\ny" }]} />);
    expect(out.split("\n")[2]).toBe(String.raw`| a \| b | fail | x y |`);
  });

  it("renders nothing when there are no checks or no verdict", () => {
    expect(render(() => <ChecksTable checks={[]} />)).toBe("");
    expect(render(() => <ChecksTable checks={undefined} />)).toBe("");
  });
});

describe("Evidence", () => {
  const base = "https://github.com/acme/api/blob/factory/issue-7-evidence";

  it("lists files as links and shows images inline", () => {
    const out = render(() => (
      <Evidence repo="acme/api" branch="factory/issue-7-evidence" names={["log.txt", "s.PNG", "b.jpg"]} />
    ));
    expect(out).toBe(
      `- [log.txt](${base}/log.txt)\n\n![s.PNG](${base}/s.PNG?raw=true)\n\n![b.jpg](${base}/b.jpg?raw=true)`,
    );
  });

  it("escapes a file name's brackets in its label and encodes it in its link", () => {
    const out = render(() => <Evidence repo="acme/api" branch="b" names={["a] [b (1).txt", "x].png"]} />);
    expect(out).toBe(
      "- [a\\] \\[b (1).txt](https://github.com/acme/api/blob/b/a%5D%20%5Bb%20%281%29.txt)\n\n![x\\].png](https://github.com/acme/api/blob/b/x%5D.png?raw=true)",
    );
  });

  it("renders nothing without files or without a branch", () => {
    expect(render(() => <Evidence repo="acme/api" branch="b" names={[]} />)).toBe("");
    expect(render(() => <Evidence repo="acme/api" branch={null} names={["a.txt"]} />)).toBe("");
  });
});

describe("TestOutput", () => {
  it("shows the tail of the output in a collapsed block", () => {
    const out = render(() => <TestOutput text={"0123456789"} chars={4} />);
    expect(out).toBe("<details><summary>Test output (tail)</summary>\n\n```\n6789\n```\n</details>");
  });

  it("fences output that holds a fence with a longer one", () => {
    const out = render(() => <TestOutput text={"a\n```\nb"} />);
    expect(out).toBe("<details><summary>Test output (tail)</summary>\n\n````\na\n```\nb\n````\n</details>");
  });

  it("renders nothing for empty output", () => {
    expect(render(() => <TestOutput text="" />)).toBe("");
  });
});

describe("StepProtocol", () => {
  it("names the step's kind, the skills and inputs directories and the result file contract", () => {
    expect(render(<StepProtocol kind="plan" />)).toBe(
      [
        "---",
        "",
        "This is the factory's `plan` step. Follow the stage instructions above; the skills you may use are in /home/agent/.claude/skills/. " +
          "Your inputs are in /workspace/.factory/. Write one JSON object that matches " +
          "/workspace/schemas/plan.result.schema.json to the file named by the FACTORY_RESULT_FILE environment variable.",
      ].join("\n"),
    );
  });
});

describe("ProtectedPaths", () => {
  it("lists the paths the agent must not edit under a heading", () => {
    expect(render(<ProtectedPaths paths={[".github/workflows/**", ".github/CODEOWNERS"]} />)).toBe(
      "## Do not edit\n\n- .github/workflows/**\n- .github/CODEOWNERS",
    );
  });

  it("prints nothing when no path is protected", () => {
    expect(render(<ProtectedPaths paths={[]} />)).toBe("");
  });
});

describe("RunRef and IssueRef", () => {
  it("name the factory run and link the issue by number", () => {
    expect(render(() => <RunRef id="r-7f3a" />)).toBe("Factory run `r-7f3a`");
    expect(render(() => <IssueRef number={42} />)).toBe("#42");
  });
});

describe("TestCommand", () => {
  it("names the command the verifier runs", () => {
    expect(render(<TestCommand command="npm test" />)).toBe("## Test command\n\n`npm test`");
  });

  it("prints nothing when there is no test command", () => {
    expect(render(<TestCommand command={null} />)).toBe("");
  });
});
