import { relative } from "node:path";

import type { Dict } from "./config.js";

export interface ScorerFile {
  path: string;
  front: Dict;
  body: string;
}

export function checkScorer(
  { path, front, body }: ScorerFile,
  workers: ReadonlyMap<string, unknown>,
  stages: ReadonlyMap<string, unknown>,
): void {
  if (body.trim() === "") throw new Error(`${path}: the rubric (the text after the front matter) must not be empty`);
  for (const worker of front.workers ?? []) {
    if (!workers.has(worker)) throw new Error(`${path}: workers names unknown worker '${worker}'`);
  }
  for (const stage of front.stages ?? []) {
    if (!stages.has(stage)) throw new Error(`${path}: stages names unknown stage '${stage}'`);
  }
  const labels: ReadonlyArray<Dict> = front.labels;
  const repeated = labels.find(({ value }, index) => labels.findIndex((label) => label.value === value) !== index);
  if (repeated) throw new Error(`${path}: labels must have unique values: '${repeated.value}' is repeated`);
  if (!labels.some(({ score }) => score >= front.passingScore))
    throw new Error(`${path}: labels need one scoring at or above passingScore ${front.passingScore}`);
  if (!labels.some(({ score }) => score < front.passingScore))
    throw new Error(`${path}: labels need one scoring below passingScore ${front.passingScore}`);
}

export function checkScorerNames(root: string, scorers: ReadonlyArray<ScorerFile>): void {
  const owners = new Map<string, string>();
  for (const { path, front } of scorers) {
    const owner = owners.get(front.name);
    if (owner !== undefined)
      throw new Error(`${path}: scorer name '${front.name}' is already used by ${relative(root, owner)}`);
    owners.set(front.name, path);
  }
}
