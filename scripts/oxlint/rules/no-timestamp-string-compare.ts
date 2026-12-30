import { defineRule } from "@oxlint/plugins";

const timestampNamePattern =
  /(?:^|_)(?:created|updated|waiting|expires|last_seen|assigned|started|finished|completed|closed|merged)_(?:at|since)$|(?:created|updated|waiting|expires|lastSeen|assigned|started|finished|completed|closed|merged)(?:At|Since)$/u;

const comparisonOperators = new Set(["<", "<=", ">", ">="]);

function isNodeObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).type === "string";
}

function isCallTo(node: Record<string, unknown>, objectName: string | null, propertyName: string): boolean {
  if (node.type !== "CallExpression" || !isNodeObject(node.callee)) return false;
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || !isNodeObject(callee.property)) return false;
  if (callee.property.name !== propertyName) return false;
  if (objectName === null) return true;
  return isNodeObject(callee.object) && callee.object.type === "Identifier" && callee.object.name === objectName;
}

function isNumericTimestamp(node: Record<string, unknown>): boolean {
  if (isCallTo(node, "Date", "parse") || isCallTo(node, "Date", "now") || isCallTo(node, null, "getTime")) return true;
  if (
    node.type === "CallExpression" &&
    isNodeObject(node.callee) &&
    node.callee.type === "Identifier" &&
    node.callee.name === "Number"
  )
    return true;
  return node.type === "Literal" && typeof node.value === "number";
}

function looksLikeTimestampString(node: Record<string, unknown>): boolean {
  if (isNumericTimestamp(node)) return false;
  if (isCallTo(node, null, "toISOString")) return true;
  if (isCallTo(node, null, "slice") && isNodeObject(node.callee) && isNodeObject(node.callee.object)) {
    if (isCallTo(node.callee.object, null, "toISOString")) return true;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return timestampNamePattern.test(node.name);
  }
  if (
    node.type === "MemberExpression" &&
    node.computed !== true &&
    isNodeObject(node.property) &&
    node.property.type === "Identifier" &&
    typeof node.property.name === "string"
  ) {
    return timestampNamePattern.test(node.property.name);
  }
  return false;
}

/**
 * Prevent comparing ISO timestamp strings lexicographically (e.g. `c.created_at > since.slice(0, 19)`),
 * which breaks across whole-second truncation and mixed offsets (regression b0a3a0a6).
 */
export const noTimestampStringCompareRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow relational comparison of timestamp strings; compare Date.parse(...) or .getTime() instead.",
    },
    messages: {
      stringCompare: "Compare parsed numeric timestamps (`Date.parse(...)` or `.getTime()`), not timestamp strings.",
    },
    schema: [],
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (!comparisonOperators.has(node.operator)) return;
        const left = node.left as unknown as Record<string, unknown>;
        const right = node.right as unknown as Record<string, unknown>;
        if (isNumericTimestamp(left) || isNumericTimestamp(right)) return;
        if (looksLikeTimestampString(left) || looksLikeTimestampString(right)) {
          context.report({ node, messageId: "stringCompare" });
        }
      },
    };
  },
});
