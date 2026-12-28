import { defineRule } from "@oxlint/plugins";

export const noPrivateFieldsRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow ES #private fields and methods; use TypeScript private modifiers instead.",
    },
    messages: {
      disallowed: "Avoid ES `#{{name}}` private syntax; use TypeScript's `private` modifier instead.",
    },
    schema: [],
  },
  createOnce(context) {
    return {
      PrivateIdentifier(node) {
        context.report({
          node,
          messageId: "disallowed",
          data: { name: node.name },
        });
      },
    };
  },
});
