import { describe, expect, it } from "vitest";
import { render, run } from "../src/template.js";
import { ctxWith } from "./fixtures.js";

describe("render", () => {
  it("prints an unordered list, one item per line", () => {
    const out = render(
      <ul>
        <li>Write tests first</li>
        <li>Keep the diff small</li>
      </ul>,
    );
    expect(out).toBe("- Write tests first\n- Keep the diff small");
  });

  it("numbers an ordered list from 1", () => {
    const out = render(
      <ol>
        <li>Plan</li>
        <li>Implement</li>
      </ol>,
    );
    expect(out).toBe("1. Plan\n2. Implement");
  });

  it("separates blocks with one blank line", () => {
    const out = render(
      <>
        <p>First paragraph.</p>
        <p>Second paragraph.</p>
      </>,
    );
    expect(out).toBe("First paragraph.\n\nSecond paragraph.");
  });

  it("renders nothing for false, null and undefined, and leaves no gap", () => {
    const high = false;
    const out = render(
      <>
        <p>Before.</p>
        {high && <p>Only when high.</p>}
        {null}
        {undefined}
        <p>After.</p>
      </>,
    );
    expect(out).toBe("Before.\n\nAfter.");
  });

  it("prints inline tags as Markdown inside a paragraph", () => {
    const out = render(
      <p>
        Run <code>npm test</code>, <strong>never</strong> skip it, <em>ever</em>. See <a href="https://example.com/docs">the docs</a>.
      </p>,
    );
    expect(out).toBe("Run `npm test`, **never** skip it, *ever*. See [the docs](https://example.com/docs).");
  });

  it("prints heading tags, and a raw heading line between elements stays a block", () => {
    const out = render(
      <>
        <h1>Title</h1>
        ## Rules
        <ul>
          <li>Write tests first</li>
        </ul>
        <h3>Notes</h3>
      </>,
    );
    expect(out).toBe("# Title\n\n## Rules\n\n- Write tests first\n\n### Notes");
  });

  it("reads the run of the render it belongs to", () => {
    const template = () => <p>Risk: {String((run.plan as { risk: string }).risk)}</p>;
    expect(render(template, ctxWith({ plan: { risk: "high" } }))).toBe("Risk: high");
    expect(render(template, ctxWith({ plan: { risk: "low" } }))).toBe("Risk: low");
  });
});
