import type { Location, SourceCode } from "@oxlint/plugins";

export function firstLineLoc(sourceCode: SourceCode, loc: Location): Location {
  if (loc.end.line === loc.start.line) return loc;
  const text = sourceCode.lines[loc.start.line - 1] ?? "";
  const column = Math.max(loc.start.column, text.trimEnd().length);
  return { start: loc.start, end: { line: loc.start.line, column } };
}
