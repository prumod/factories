/**
 * What this factory does with each corpus definition (spec #326, ticket #340): it loads, or it is rejected with one
 * exact reason, and the reason is one that #326 records. `<root>` stands for the definition's folder.
 *
 * Reasons come from three places in #326, named in `rule`:
 *  - decision 13: a feature that changes what a run does or can access is rejected at load (an unsupported trigger
 *    event, runner platform or harness type);
 *  - the owner's approval of 2026-12-11: a definition without a Blueprint is rejected;
 *  - a temporary limitation recorded on #326: it lifts when its ticket ships, and then this table must change (the
 *    test that reads it fails and names the definition), so a limitation never hides a definition for good.
 *
 * A loader reports the first problem it finds, so a definition that breaks two rules shows the earlier one.
 */
export type Outcome = { loads: true } | { rejected: string; rule: string };

const rejected = (rule: string, reason: string): Outcome => ({ rejected: reason, rule });

const NO_BLUEPRINT = rejected(
  "no Blueprint (approved 2026-12-11, #331)",
  "<root>/factory.yaml: definitions without a blueprint are not supported yet",
);
const NO_RUNNER = rejected(
  "no Runner (temporary limitation, until #364)",
  "runners/: a definition without a Runner is not supported yet",
);
const MENTIONED = (automation: string): Outcome =>
  rejected(
    "decision 13: a trigger event the factory does not run",
    `<root>/automations/${automation}/automation.md: trigger 'github/issue_mentioned' is not supported yet`,
  );

/** Warp's 21 example factories, normalised. */
export const WARP_OUTCOMES: Readonly<Record<string, Outcome>> = {
  "blueprint-human-gate": NO_RUNNER,
  "blueprint-linear": NO_RUNNER,
  "blueprint-revision-loop": NO_RUNNER,
  "code-review-only": NO_BLUEPRINT,
  "common-automations": NO_BLUEPRINT,
  "cve-remediation": MENTIONED("github-mention"),
  "github-assigned-issue": NO_BLUEPRINT,
  "github-skill": NO_BLUEPRINT,
  "jira-to-pr": NO_BLUEPRINT,
  "linear-to-pr": NO_BLUEPRINT,
  "monorepo-product": { loads: true },
  "multi-harness": rejected(
    "decision 13: a harness type the factory does not run (Warp's `claude`)",
    "<root>/workers/implementer/worker.md: harness type 'claude' is not supported yet",
  ),
  "pqc-migration": MENTIONED("github-mention-assign"),
  "product-change-implementation": MENTIONED("issue-mentioned"),
  "related-services": { loads: true },
  "sdlc-issue-to-pr": rejected(
    "decision 13: an unsupported runner platform",
    "<root>/runners/macos-build.yaml: runner platform 'macos' is not supported yet",
  ),
  "self-hosted-worker": NO_BLUEPRINT,
  "single-repo-quickstart": NO_BLUEPRINT,
  "slack-to-pr": NO_BLUEPRINT,
  "ui-verification": NO_BLUEPRINT,
  "warp-default-blueprint": rejected(
    "temporary limitation of #334: a Gate on a nested Scope",
    "blueprint stage 'work': Gates on a nested Scope are not supported yet",
  ),
};

/** The spec's eleven documentation snippets, wrapped into the ten trees of `doc-trees.ts`. */
export const DOC_OUTCOMES: Readonly<Record<string, Outcome>> = {
  automation: { loads: true },
  benchmark: { loads: true },
  blueprint: { loads: true },
  "readme-blueprint": { loads: true },
  factory: NO_BLUEPRINT,
  runner: { loads: true },
  scorer: { loads: true },
  skill: { loads: true },
  webhook: { loads: true },
  worker: { loads: true },
};
