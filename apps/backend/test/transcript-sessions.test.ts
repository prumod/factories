/**
 * A resumed step appends each session's raw output to one file, with no marker between them. The
 * transcript response does not carry events yet, so this one case reads the module's public function.
 */
import { expect, test } from "vitest";

import { readTranscript } from "../src/transcript.js";

const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
const finishes = (provider: "claude" | "agy", text: string) => readTranscript(provider, text).events.filter((e) => e.kind === "finish").map((e) => e.line);

test("a Claude transcript of several sessions has a finish event for every result line", () => {
  const session = (text: string) => [{ type: "assistant", message: { content: [{ type: "text", text }] } }, { type: "result", subtype: "success", result: text }];
  expect(finishes("claude", jsonl([...session("one"), ...session("two"), ...session("three")]))).toEqual([1, 3, 5]);
});

test("an agy transcript of several sessions has a finish event for every result line", () => {
  const session = [{ event: "init", init: { model: "m" } }, { event: "result", result: { status: "SUCCESS", response: "ok" } }];
  expect(finishes("agy", jsonl([...session, ...session]))).toEqual([1, 3]);
});
