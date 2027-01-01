import { longFunctionRule } from "./martinfowler/rules/long-function.ts";
import { longParameterListRule } from "./martinfowler/rules/long-parameter-list.ts";
import { mysteriousNameRule } from "./martinfowler/rules/mysterious-name.ts";
import { maxTernaryDepthRule } from "./rules/max-ternary-depth.ts";
import { noDisabledTypeAssertionRulesRule } from "./rules/no-disabled-type-assertion-rules.ts";
import { noModuleMockingRule } from "./rules/no-module-mocking.ts";
import { noPrivateFieldsRule } from "./rules/no-private-fields.ts";
import { noStatementsBetweenExpectsRule } from "./rules/no-statements-between-expects.ts";
import { noTimestampStringCompareRule } from "./rules/no-timestamp-string-compare.ts";
import { noUnleasedGitPushRule } from "./rules/no-unleased-git-push.ts";
import { requireSafetyCommentForTypeAssertionRule } from "./rules/require-safety-comment-for-type-assertion.ts";

export default {
  meta: { name: "factory" },
  rules: {
    "max-ternary-depth": maxTernaryDepthRule,
    "no-disabled-type-assertion-rules": noDisabledTypeAssertionRulesRule,
    "no-module-mocking": noModuleMockingRule,
    "no-private-fields": noPrivateFieldsRule,
    "no-statements-between-expects": noStatementsBetweenExpectsRule,
    "no-timestamp-string-compare": noTimestampStringCompareRule,
    "no-unleased-git-push": noUnleasedGitPushRule,
    "require-safety-comment-for-type-assertion": requireSafetyCommentForTypeAssertionRule,
    "long-function": longFunctionRule,
    "long-parameter-list": longParameterListRule,
    "mysterious-name": mysteriousNameRule,
  },
};
