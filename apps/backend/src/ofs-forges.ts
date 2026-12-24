import type { Dict } from "./config.js";

const repositoriesOf = (raw: Dict): ReadonlyArray<Dict> => raw.repositories ?? [];

export function checkRepositoryForges(raw: Dict, path: string): void {
  if ((raw.codeForges ?? []).length < 2) return;
  const missing = repositoriesOf(raw).find(({ codeForge }) => codeForge === undefined);
  if (missing) {
    throw new Error(
      `${path}: codeForges lists several forges, so repository '${missing.owner}/${missing.name}' must declare codeForge`,
    );
  }
}

const forgeOf = (raw: Dict, repository: Dict): string | undefined =>
  repository.codeForge ?? (raw.codeForges?.length === 1 ? raw.codeForges[0] : undefined);

export function checkRequiredRepos(raw: Dict, requiredRepos: ReadonlyArray<Dict> | undefined, source: string): void {
  for (const { owner, name, codeForge } of requiredRepos ?? []) {
    const label = `${owner}/${name}`;
    const named = repositoriesOf(raw).filter((repository) => repository.owner === owner && repository.name === name);
    const matches =
      codeForge === undefined ? named : named.filter((repository) => forgeOf(raw, repository) === codeForge);
    if (matches.length === 0) {
      throw new Error(
        `${source}: requiredRepos '${label}'${codeForge === undefined ? "" : ` on ${codeForge}`} matches no repository in factory.yaml`,
      );
    }
    const forges = [...new Set(matches.map((repository) => forgeOf(raw, repository)))];
    if (codeForge === undefined && forges.length > 1) {
      throw new Error(
        `${source}: requiredRepos '${label}' exists on several forges (${forges.join(", ")}): declare its codeForge`,
      );
    }
  }
}
