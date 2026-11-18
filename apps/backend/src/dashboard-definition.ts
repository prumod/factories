import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

import type { DefinitionFile, DefinitionFileContent, DefinitionKind, DefinitionList, FactorySettings } from "@factory/api";

import type { Config } from "./config.js";

export const DEFINITION_FILE_LIMIT_BYTES = 1024 * 1024;

const KINDS: readonly DefinitionKind[] = ["agents", "automations", "runners", "skills", "policies", "messages", "prompts"];

export type DefinitionSource = Pick<Config, "files" | "definitionDir" | "version">;

function kindOf(path: string): DefinitionKind | null {
  if (path === "factory.yaml") return "factory";
  const top = path.split("/", 1)[0];
  return KINDS.find((k) => k === top) ?? null;
}

export function definitionList(definition: DefinitionSource): DefinitionList {
  const files = definition.files.flatMap((path): DefinitionFile[] => {
    const kind = kindOf(path);
    return kind ? [{ path, kind }] : [];
  });
  return { version: definition.version, files };
}

export type FileResult = { file: DefinitionFileContent } | { status: 404 | 413; error: string };

/**
 * One file of the loaded definition. The request names a path from the definition's own list, never
 * a place on disk; the file is read only when its real path (symlinks resolved) stays in the definition directory.
 */
export async function definitionFile(definition: DefinitionSource, path: string, redact: (text: string) => string, limit = DEFINITION_FILE_LIMIT_BYTES): Promise<FileResult> {
  const missing: FileResult = { status: 404, error: "no such file" };
  if (!definition.files.includes(path)) return missing;
  const root = await realpath(definition.definitionDir).catch(() => null);
  const real = root && (await realpath(resolve(definition.definitionDir, path)).catch(() => null));
  if (!root || !real || !real.startsWith(root + sep)) return missing;
  const { size, isFile } = await stat(real).then((s) => ({ size: s.size, isFile: s.isFile() }));
  if (!isFile) return missing;
  if (size > limit) return { status: 413, error: `${path} is ${(size / 1024).toFixed(0)} KB, too large to show here.` };
  return { file: { path, content: redact(await readFile(real, "utf-8")) } };
}

export interface SettingsSources {
  definition: Pick<Config, "targetRepo" | "baseBranch" | "limit" | "pollIntervalS" | "timeoutsMinutes" | "planApprovalRisks" | "waitForChecks" | "protectedPaths" | "testCommand" | "gitAuthor" | "notifyAdapter" | "notifyEvents">;
  githubAppId: string | null;
  notifierConfigured: boolean;
  allowedLogin: string;
}

export function factorySettings({ definition: d, githubAppId, notifierConfigured, allowedLogin }: SettingsSources, redact: (text: string) => string): FactorySettings {
  const author = d.gitAuthor;
  return {
    targetRepository: redact(d.targetRepo),
    baseBranch: redact(d.baseBranch),
    maxConcurrentRuns: d.limit("max_concurrent_runs"),
    maxFixAttempts: d.limit("max_fix_attempts"),
    maxStepRetries: d.limit("max_step_retries"),
    pollIntervalSeconds: d.pollIntervalS,
    timeoutsMinutes: d.timeoutsMinutes,
    planApprovalRisks: d.planApprovalRisks.map(redact),
    waitForCiChecks: d.waitForChecks,
    protectedPaths: d.protectedPaths.map(redact),
    testCommand: d.testCommand === null ? null : redact(d.testCommand),
    gitAuthor: { name: redact(author.name), email: redact(author.email) },
    notifications: { adapter: redact(d.notifyAdapter), events: d.notifyEvents.map(redact), configured: notifierConfigured },
    githubAppId,
    allowedLogin,
  };
}
