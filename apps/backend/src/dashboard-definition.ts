import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

import type {
  DefinitionFile,
  DefinitionFileContent,
  DefinitionKind,
  DefinitionList,
  FactorySettings,
} from "@factory/api";

import type { Config, GitHubFolder } from "./config.js";

export const DEFINITION_FILE_LIMIT_BYTES = 1024 * 1024;

const KINDS: ReadonlyArray<DefinitionKind> = [
  "workers",
  "stages",
  "automations",
  "runners",
  "skills",
  "policies",
  "stakes",
  "scorers",
  "benchmarks",
  "webhooks",
];

export type DefinitionSource = Pick<Config, "files" | "definitionDir" | "version" | "githubFolder" | "notRunningYet">;

function kindOf(path: string): DefinitionKind | null {
  if (path === "factory.yaml") return "factory";
  const top = path.split("/", 1)[0];
  return KINDS.find((k) => k === top) ?? null;
}

export function definitionList(definition: DefinitionSource, githubWebUrl: string): DefinitionList {
  const files = definition.files.flatMap((path): Array<DefinitionFile> => {
    const kind = kindOf(path);
    const feature = definition.notRunningYet.get(path);
    return kind ? [{ path, kind, ...(feature === undefined ? {} : { notRunningYet: feature }) }] : [];
  });
  const folderUrl = definition.githubFolder === null ? null : folderPageUrl(definition.githubFolder, githubWebUrl);
  return { version: definition.version, files, folderUrl };
}

/** The GitHub page of a folder at its commit: `<github>/<owner>/<name>/tree/<sha>/<path>`, every segment encoded. */
export function folderPageUrl({ repo, path, sha }: GitHubFolder, githubWebUrl: string): string {
  const segments = [...repo.split("/"), "tree", sha, ...path.split("/").filter((s) => s !== "")];
  return [githubWebUrl, ...segments.map(encodeURIComponent)].join("/");
}

export type FileResult = { file: DefinitionFileContent } | { status: 404 | 413; error: string };

export type DefinitionSnapshot = ReadonlyMap<string, FileResult>;

/**
 * The definition's files as the factory loaded them, read and redacted once: the screens show what
 * the version hashes, not what is on disk later. A file whose real path (symlinks resolved) leaves
 * the definition directory, or that is over the limit, is kept as a refusal instead of content.
 */
export function snapshotDefinition(
  definition: Pick<Config, "files" | "definitionDir">,
  redact: (text: string) => string,
  limit = DEFINITION_FILE_LIMIT_BYTES,
): DefinitionSnapshot {
  const root = realpathSync(definition.definitionDir);
  const snapshot = new Map<string, FileResult>();
  for (const path of definition.files) {
    const real = realpathSync(resolve(definition.definitionDir, path));
    const { size } = statSync(real);
    if (!real.startsWith(root + sep)) snapshot.set(path, { status: 404, error: "no such file" });
    else if (size > limit)
      snapshot.set(path, { status: 413, error: `${path} is ${(size / 1024).toFixed(0)} KB, too large to show here.` });
    else snapshot.set(path, { file: { path, content: redact(readFileSync(real, "utf8")) } });
  }
  return snapshot;
}

export function definitionFile(snapshot: DefinitionSnapshot, path: string): FileResult {
  return snapshot.get(path) ?? { status: 404, error: "no such file" };
}

export interface SettingsSources {
  definition: Pick<
    Config,
    | "targetRepo"
    | "baseBranch"
    | "limit"
    | "pollIntervalS"
    | "timeoutsMinutes"
    | "gateTimeoutsMinutes"
    | "planApprovalRisks"
    | "waitForChecks"
    | "protectedPaths"
    | "testCommand"
    | "gitAuthor"
    | "notifyAdapter"
    | "notifyEvents"
  >;
  githubAppId: string | null;
  notifierConfigured: boolean;
  allowedLogin: string;
  githubWebUrl: string;
}

export function factorySettings(
  { definition: d, githubAppId, notifierConfigured, allowedLogin, githubWebUrl }: SettingsSources,
  redact: (text: string) => string,
): FactorySettings {
  const author = d.gitAuthor;
  return {
    targetRepository: redact(d.targetRepo),
    baseBranch: redact(d.baseBranch),
    maxConcurrentRuns: d.limit("max_concurrent_runs"),
    maxFixAttempts: d.limit("max_fix_attempts"),
    maxStepRetries: d.limit("max_step_retries"),
    pollIntervalSeconds: d.pollIntervalS,
    timeoutsMinutes: d.timeoutsMinutes,
    gateTimeoutsMinutes: d.gateTimeoutsMinutes,
    planApprovalRisks: d.planApprovalRisks.map(redact),
    waitForCiChecks: d.waitForChecks,
    protectedPaths: d.protectedPaths.map(redact),
    testCommand: d.testCommand === null ? null : redact(d.testCommand),
    gitAuthor: { name: redact(author.name), email: redact(author.email) },
    notifications: {
      adapter: redact(d.notifyAdapter),
      events: d.notifyEvents.map(redact),
      configured: notifierConfigured,
    },
    githubAppId,
    githubAppsUrl: `${githubWebUrl}/settings/apps`,
    allowedLogin,
  };
}
