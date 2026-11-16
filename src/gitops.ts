// Stage 1 holds only issueBranch (ported with tests/test_definition.py::test_issue_branch).
// Stage 4 ports the rest of orchestrator/gitops.py into this file.

export const BRANCH_PREFIX = "factory/";

/** factory/issue-<n>-<slug>: the only branches the push broker writes (plus their -evidence twins). */
export function issueBranch(number: number, title: string): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "change";
  return `${BRANCH_PREFIX}issue-${Math.trunc(number)}-${slug}`;
}
