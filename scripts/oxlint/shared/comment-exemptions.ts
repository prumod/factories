const directivePatterns = [
  /^\s*(?:eslint|oxlint)-(?:disable|enable)\b/u,
  /^\s*@ts-(?:expect-error|ignore|nocheck|check)\b/u,
  /^\s*\/\s*<reference\b/u,
  /^\s*@vitest-environment\b/u,
  /^\s*@jsx(?:ImportSource|Runtime|Frag)?\b/u,
  /^\s*[#@]__PURE__\s*$/u,
  /^\s*(?:prettier|oxfmt)-ignore\b/u,
  /^\s*shellcheck\s/u,
  /^\s*zizmor:\s*ignore\b/u,
  /^\s*yaml-language-server:/u,
  /^\s*allow-skip:/u,
  /^\s*v\d+(?:\.\d+)*\s*$/u,
];

const safetyPattern = /(?:^|[^\p{L}\p{N}_])SAFETY\s*:\s*\S/u;

export function isExemptComment(value: string): boolean {
  return safetyPattern.test(value) || directivePatterns.some((pattern) => pattern.test(value));
}
