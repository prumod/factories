/**
 * The forge rules of SPEC.md section 5.1. The schema cannot express them: they compare `repositories`, `codeForges`
 * and the `requiredRepos` of a Worker or an automation. This factory then rejects `requiredRepos` and every forge but
 * GitHub as not supported yet; these checks run first, so a definition that breaks the spec says so.
 */
import type { Dict } from "./config.js";

const repositoriesOf = (raw: Dict): ReadonlyArray<Dict> => raw.repositories ?? [];

/** M5: with more than one entry in `codeForges`, every repository declares its `codeForge`. */
export function checkRepositoryForges(raw: Dict, path: string): void {
  if ((raw.codeForges ?? []).length < 2) return;
  const missing = repositoriesOf(raw).find(({ codeForge }) => codeForge === undefined);
  if (missing) {
    throw new Error(
      `${path}: codeForges lists several forges, so repository '${missing.owner}/${missing.name}' must declare codeForge`,
    );
  }
}

/** The forge a repository entry is on: its own `codeForge`, else the factory's only forge. */
const forgeOf = (raw: Dict, repository: Dict): string | undefined =>
  repository.codeForge ?? (raw.codeForges?.length === 1 ? raw.codeForges[0] : undefined);

/** M6 and M7: every `requiredRepos` entry matches a declared repository, and names its forge when several match. */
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
