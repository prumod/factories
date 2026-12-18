import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

import type { Dict } from "./config.js";

const validators = new Map<string, Ajv2020>();

const extensions = "factory-extensions.schema.json";
const factoryKeys = [
  "alias",
  "base_branch",
  "code_review",
  "git_author",
  "incidents",
  "max_concurrent_runs",
  "max_fix_attempts",
  "max_goal_rounds",
  "max_step_retries",
  "merge",
  "notify",
  "poll_interval_seconds",
  "protected_paths",
  "runs",
  "sandbox_user",
  "scheduler",
  "test_command",
  "timeouts_minutes",
  "wait_for_ci_checks",
];
const stageSkills = { $ref: `${extensions}#/$defs/stage/properties/skills` };

/** Adds our keys to an upstream `properties` object; a key upstream already defines means the overlay no longer matches. */
function addKeys(name: string, pointer: string, target: unknown, keys: Dict): void {
  if (!target || typeof target !== "object") throw new Error(`${name}: ${pointer} missing`);
  const taken = Object.keys(keys).filter((key) => Object.hasOwn(target, key));
  if (taken.length > 0) throw new Error(`${name}: ${pointer} already defines ${taken.join(", ")}`);
  Object.assign(target, keys);
}

export function overlaySchema(name: string, schema: Dict): Dict {
  if (name === "factory.schema.json") {
    addKeys(
      name,
      "/properties",
      schema.properties,
      Object.fromEntries(factoryKeys.map((key) => [key, { $ref: `${extensions}#/properties/${key}` }])),
    );
    // A trusted action is a root delivery target. Nested Scopes keep the upstream Stage schema.
    const stages = schema.$defs.blueprintStages;
    schema.$defs.blueprint.properties.stages = {
      ...stages,
      additionalProperties: {
        if: { type: "object", required: ["action"] },
        then: { $ref: `${extensions}#/$defs/mergeAction` },
        else: stages.additionalProperties,
      },
    };
    addKeys(name, "/$defs/blueprintStage/properties", schema.$defs?.blueprintStage?.properties, {
      skills: stageSkills,
      comment: {
        type: "string",
        minLength: 1,
        description:
          "The name of one output of the Stage's result (a field of `outputs`, else a top-level field) that the core posts on the issue once per visit.",
      },
      goal_rounds: { $ref: `${extensions}#/$defs/stage/properties/goal_rounds` },
      rework_limit: { $ref: `${extensions}#/$defs/stage/properties/rework_limit` },
    });
  }
  if (name === "automation.schema.json") {
    addKeys(name, "/$defs/trigger/properties", schema.$defs?.trigger?.properties, {
      timezone: { type: "string", minLength: 1 },
    });
  }
  if (name === "worker.schema.json") {
    addKeys(name, "/properties", schema.properties, { skills: stageSkills });
  }
  return schema;
}

function ofsValidator(coreDir: string): Ajv2020 {
  const cached = validators.get(coreDir);
  if (cached) return cached;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormatsModule.default(ajv);
  ajv.addSchema(JSON.parse(readFileSync(join(coreDir, "schemas", extensions), "utf8")), extensions);
  const dir = join(coreDir, "schemas", "open-factory-spec");
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".schema.json"))) {
    const schema: Dict = JSON.parse(readFileSync(join(dir, name), "utf8"));
    ajv.addSchema(overlaySchema(name, schema), name);
  }
  validators.set(coreDir, ajv);
  return ajv;
}

export function checkOfsSchema(coreDir: string, name: string, path: string, value: unknown): Dict {
  const validate = ofsValidator(coreDir).getSchema<Dict>(name);
  if (!validate) throw new Error(`missing open-factory-spec schema '${name}'`);
  const doc: Dict = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  if (validate(value)) return doc;
  const platform = name === "runner.schema.json" ? doc.platform : undefined;
  const details = validate.errors?.map(({ instancePath, keyword, params, message }) => {
    if (platform && instancePath === "/platform" && keyword === "not") {
      if (platform.os === "windows") return "/platform: Windows runners cannot declare linux or mac settings";
      if (platform.os === "macos") return "/platform: macOS runners cannot declare linux settings";
      return "/platform: Linux runners cannot declare mac settings";
    }
    const key = params.additionalProperty ?? params.missingProperty ?? params.propertyName;
    if (instancePath === "/workerDefaults" && keyword === "oneOf")
      return "/workerDefaults: declare exactly one of model or harness";
    if (name === "worker.schema.json" && keyword === "not" && instancePath === "")
      return "/: model and harness are mutually exclusive";
    return `${instancePath || "/"}: ${key ? `'${key}' ` : ""}${message ?? keyword}`;
  });
  throw new Error(`${path}: ${details?.join("; ")} [OFS ${name}]`);
}
