import { relative, sep } from "node:path";

import { defineRule } from "@oxlint/plugins";

import { isExemptComment } from "../shared/comment-exemptions.ts";

const baselineOption = (options: unknown): Readonly<Record<string, number>> => {
  if (!Array.isArray(options)) return {};
  const first: unknown = options[0];
  if (typeof first !== "object" || first === null || !("baseline" in first)) return {};
  const { baseline } = first;
  if (typeof baseline !== "object" || baseline === null) return {};
  return Object.fromEntries(
    Object.entries(baseline).flatMap(([file, count]) => (typeof count === "number" ? [[file, count]] : [])),
  );
};

export const noCommentsRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow comments other than tool directives and SAFETY justifications; files listed in the baseline may keep at most their listed count.",
    },
    messages: {
      banned:
        "Comments are banned (docs/reference/code-comments.md). Make the code say it, or record the decision in an ADR.",
      overBaseline:
        "This file has {{found}} comments, but oxlint.comment-baseline.ts allows {{allowed}}. Delete comments; never raise the baseline.",
      belowBaseline:
        "This file has {{found}} comments, fewer than the {{allowed}} oxlint.comment-baseline.ts allows. Run `bun scripts/comment-audit.ts baseline` to lower it.",
    },
    schema: [
      {
        type: "object",
        properties: {
          baseline: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        },
        additionalProperties: false,
      },
    ],
  },
  createOnce(context) {
    return {
      Program(program) {
        const file = relative(context.cwd, context.filename).split(sep).join("/");
        const allowed = baselineOption(context.options)[file] ?? 0;
        const found = context.sourceCode
          .getAllComments()
          .filter((comment) => comment.type !== "Shebang" && !isExemptComment(comment.value));
        if (allowed === 0) {
          found.forEach((comment) => context.report({ node: comment, messageId: "banned" }));
          return;
        }
        if (found.length === allowed) return;
        context.report({
          node: found[0] ?? program,
          messageId: found.length > allowed ? "overBaseline" : "belowBaseline",
          data: { found: String(found.length), allowed: String(allowed) },
        });
      },
    };
  },
});
