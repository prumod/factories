import { defineRule } from "@oxlint/plugins";

const gitHelperNames = new Set(["git", "gitRun"]);

function isNodeObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).type === "string";
}

function isGitCall(callee: Record<string, unknown>): boolean {
  if (callee.type === "Identifier" && typeof callee.name === "string") return gitHelperNames.has(callee.name);
  if (
    callee.type === "MemberExpression" &&
    callee.computed !== true &&
    isNodeObject(callee.property) &&
    callee.property.type === "Identifier" &&
    typeof callee.property.name === "string"
  ) {
    return gitHelperNames.has(callee.property.name);
  }
  return false;
}

function elementStringValue(element: unknown): string | null {
  if (!isNodeObject(element)) return null;
  if (element.type === "Literal" && typeof element.value === "string") return element.value;
  if (element.type === "TemplateLiteral" && Array.isArray(element.quasis) && element.quasis.length > 0) {
    const first = element.quasis[0];
    if (isNodeObject(first) && typeof first.value === "object" && first.value !== null) {
      const raw = (first.value as Record<string, unknown>).raw;
      if (typeof raw === "string") return raw;
    }
  }
  return null;
}

/**
 * Require `--force-with-lease=...` on every `git(..., ["push", ...])` call so a push never overwrites
 * commits pushed by a person (regressions a43f7f16, dfb8f38b, 8e90dae4).
 */
export const noUnleasedGitPushRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require --force-with-lease on git push invocations inside core code.",
    },
    messages: {
      unleasedPush:
        "Every `git push` call must include `--force-with-lease=<ref>:<expected>` so concurrent remote commits are never overwritten.",
    },
    schema: [],
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = node.callee as unknown as Record<string, unknown>;
        if (!isGitCall(callee)) return;
        const args = node.arguments as unknown as Array<unknown>;
        const arrayArg = args.find((arg) => isNodeObject(arg) && arg.type === "ArrayExpression") as
          | Record<string, unknown>
          | undefined;
        if (!arrayArg || !Array.isArray(arrayArg.elements)) return;
        const strings = arrayArg.elements.map(elementStringValue).filter((v): v is string => v !== null);
        if (strings[0] !== "push") return;
        const hasLease = strings.some((item) => item.startsWith("--force-with-lease="));
        if (!hasLease) {
          context.report({ node, messageId: "unleasedPush" });
        }
      },
    };
  },
});
