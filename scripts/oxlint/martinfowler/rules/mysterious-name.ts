import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";

import {
  booleanOption,
  isFunctionNode,
  isIgnoredTestFile,
  resolveVariable,
  stringListOption,
  unwrap,
} from "../shared.ts";

const defaultVerbs = [
  "apply",
  "check",
  "do",
  "doWork",
  "ensure",
  "execute",
  "handle",
  "init",
  "initialize",
  "load",
  "manage",
  "parse",
  "perform",
  "prepare",
  "process",
  "resolve",
  "run",
  "sync",
  "update",
  "validate",
  "wait",
];

const defaultVagueNouns = [
  "All",
  "Data",
  "Info",
  "It",
  "Item",
  "Items",
  "Logic",
  "Stuff",
  "Thing",
  "Things",
  "Value",
  "Values",
  "Work",
];

const defaultAllowNames = ["fetch", "layer", "lookup", "make", "of"];

function isFunctionValue(init: ESTree.Expression): boolean {
  const value = unwrap(init);
  if (isFunctionNode(value)) return true;
  if (value.type !== "CallExpression") return false;
  const hasFunctionArgument = value.arguments.some(
    (argument) => argument.type !== "SpreadElement" && isFunctionNode(unwrap(argument)),
  );
  if (!hasFunctionArgument) return false;
  const callee = unwrap(value.callee);
  const constructor = callee.type === "CallExpression" ? unwrap(callee.callee) : callee;
  return (
    constructor.type === "MemberExpression" &&
    !constructor.computed &&
    constructor.property.type === "Identifier" &&
    (constructor.property.name === "fn" || constructor.property.name === "fnUntraced")
  );
}

function aliasedFunctionName(sourceCode: SourceCode, init: ESTree.Expression): string | undefined {
  const value = unwrap(init);
  if (value.type !== "Identifier") return undefined;
  const variable = resolveVariable(sourceCode, value);
  const definition = variable?.defs[0];
  if (definition === undefined) return undefined;
  const declared = definition.node;
  if (definition.type === "FunctionName" && declared.type === "FunctionDeclaration") {
    return value.name;
  }
  if (
    definition.type === "Variable" &&
    declared.type === "VariableDeclarator" &&
    declared.init !== null &&
    declared.init !== undefined &&
    isFunctionValue(declared.init)
  ) {
    return value.name;
  }
  return undefined;
}

export const mysteriousNameRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Flag top-level functions whose name is a bare generic verb, or that only alias another function (Refactoring, Mysterious Name).",
    },
    messages: {
      genericName: "Mysterious name `{{name}}`: a generic verb with no object. Rename it for the steps it performs.",
      alias: "Mysterious name `{{name}}`: only an alias of `{{target}}`. Call `{{target}}` directly.",
    },
    schema: [
      {
        type: "object",
        properties: {
          ignoreTests: { type: "boolean" },
          verbs: { type: "array", items: { type: "string" } },
          vagueNouns: { type: "array", items: { type: "string" } },
          allowNames: { type: "array", items: { type: "string" } },
          checkAliases: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [
      {
        ignoreTests: true,
        verbs: defaultVerbs,
        vagueNouns: defaultVagueNouns,
        allowNames: defaultAllowNames,
        checkAliases: true,
      },
    ],
  },
  createOnce(context) {
    let verbs: ReadonlySet<string> = new Set();
    let vagueNouns: ReadonlyArray<string> = [];
    let allowNames: ReadonlySet<string> = new Set();
    let checkAliases = true;

    const isGeneric = (name: string): boolean => {
      if (allowNames.has(name)) return false;
      if (verbs.has(name)) return true;
      return vagueNouns.some((noun) => {
        if (!name.endsWith(noun)) return false;
        return verbs.has(name.slice(0, name.length - noun.length));
      });
    };

    const checkFunctionName = (identifier: ESTree.BindingIdentifier) => {
      if (isGeneric(identifier.name)) {
        context.report({
          node: identifier,
          messageId: "genericName",
          data: { name: identifier.name },
        });
      }
    };

    const checkDeclaration = (declaration: ESTree.Node) => {
      if (declaration.type === "FunctionDeclaration") {
        if (declaration.id !== null && declaration.id !== undefined) checkFunctionName(declaration.id);
        return;
      }
      if (declaration.type !== "VariableDeclaration") return;
      for (const declarator of declaration.declarations) {
        if (declarator.id.type !== "Identifier") continue;
        if (declarator.init === null || declarator.init === undefined) continue;
        if (isFunctionValue(declarator.init)) checkFunctionName(declarator.id);
      }
    };

    return {
      before() {
        if (isIgnoredTestFile(context)) return false;
        verbs = new Set(stringListOption(context.options, "verbs", defaultVerbs));
        vagueNouns = stringListOption(context.options, "vagueNouns", defaultVagueNouns);
        allowNames = new Set(stringListOption(context.options, "allowNames", defaultAllowNames));
        checkAliases = booleanOption(context.options, "checkAliases", true);
        return undefined;
      },
      VariableDeclarator(declarator) {
        if (!checkAliases) return;
        if (declarator.parent.type !== "VariableDeclaration" || declarator.parent.kind !== "const") return;
        if (declarator.id.type !== "Identifier") return;
        if (declarator.init === null || declarator.init === undefined) return;
        const target = aliasedFunctionName(context.sourceCode, declarator.init);
        if (target === undefined || target === declarator.id.name) return;
        context.report({
          node: declarator.id,
          messageId: "alias",
          data: { name: declarator.id.name, target },
        });
      },
      Program(program) {
        for (const statement of program.body) {
          if (statement.type === "ExportDefaultDeclaration") {
            checkDeclaration(statement.declaration);
          } else if (statement.type === "ExportNamedDeclaration") {
            if (statement.declaration !== null && statement.declaration !== undefined) {
              checkDeclaration(statement.declaration);
            }
          } else {
            checkDeclaration(statement);
          }
        }
      },
    };
  },
});
