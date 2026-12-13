import { describe, expect, it } from "vitest";
import { render } from "../src/template.js";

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

  it("fences an inline code span with more backticks than the code holds", () => {
    expect(render(<code>npm test</code>)).toBe("`npm test`");
    expect(render(<code>echo `x` y</code>)).toBe("``echo `x` y``");
    expect(render(<code>`x`</code>)).toBe("`` `x` ``");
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
        Run <code>npm test</code>, <strong>never</strong> skip it, <em>ever</em>. See{" "}
        <a href="https://example.com/docs">the docs</a>.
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
});
