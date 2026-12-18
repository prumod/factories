declare module "risk-skills/pr-risk" {
  export interface FileChange {
    path: string;
    oldPath: string;
    status: string;
    added: Array<string>;
    removed: Array<string>;
  }
  export function matchesAny(path: string, patterns: ReadonlyArray<string>): boolean;
  export const QUESTIONS: Record<string, unknown>;
  export function questionsMarkdown(): string;
  export function parseUnifiedDiff(text: string): Array<FileChange>;
  export function settingsFrom(policy: unknown): { families: Array<{ family: string; pattern: string }> };
  export function diffFacts(
    files: Array<FileChange>,
    settings: ReturnType<typeof settingsFrom>,
  ): Record<string, unknown>;
  export function familiesIn(
    commits: Array<string>,
    families: ReturnType<typeof settingsFrom>["families"],
  ): Array<string>;
  export function assess(input: {
    facts: Record<string, unknown>;
    judgments: unknown;
    settings: ReturnType<typeof settingsFrom>;
  }): {
    risk: "low" | "medium" | "high";
    merger: "agent" | "person" | "blocked";
    reasons: Array<{ because: string }>;
  };
}
