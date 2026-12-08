import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/** The identifier at the root of a call chain: `expect` in `expect(x).toBe(1)`, `expect.poll(f).toBe(1)` and `await expect(x).resolves.toBe(1)`. */
function rootOfCallChain(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    if (current.type === "AwaitExpression") current = current.argument;
    else if (
      current.type === "CallExpression" &&
      current.callee.type !== "Super" &&
      current.callee.type !== "V8IntrinsicExpression"
    )
      current = current.callee;
    else if (current.type === "MemberExpression") current = current.object;
    else return current;
  }
}

function isExpectStatement(statement: ESTree.Statement | ESTree.Directive | ESTree.ModuleDeclaration): boolean {
  if (statement.type !== "ExpressionStatement") return false;
  const root = rootOfCallChain(statement.expression);
  return root.type === "Identifier" && root.name === "expect";
}

/** Keep a test's assertions together: setup runs before the first `expect`, so each assertion reads against the same state. */
export const noStatementsBetweenExpectsRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow a statement between two `expect` statements of the same block; move it before the first assertion.",
    },
    messages: {
      betweenExpects:
        "Move this statement before the first `expect` of the block, or after the last one, so the assertions sit together.",
    },
  },
  createOnce(context) {
    return {
      BlockStatement(block) {
        const statements = block.body;
        const first = statements.findIndex(isExpectStatement);
        const last = statements.findLastIndex(isExpectStatement);
        if (first === -1 || first === last) return;
        for (let index = first + 1; index < last; index += 1) {
          const statement = statements[index]!;
          if (!isExpectStatement(statement)) context.report({ node: statement, messageId: "betweenExpects" });
        }
      },
    };
  },
});
