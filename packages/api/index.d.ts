export type UserRole = "owner" | "member";

export interface CurrentUser {
  login: string;
  name: string;
  avatarUrl: string;
  role: UserRole;
}

export type AccessRequestStatus = "pending" | "approved" | "denied";

export interface AccessRequest {
  login: string;
  name: string;
  avatarUrl: string;
  status: AccessRequestStatus;
  requestedAt: string;
  decidedAt: string | null;
}

export interface AccessRequestList {
  requests: Array<AccessRequest>;
}

export interface FactorySummary {
  name: string;
}

export interface FactoryList {
  factories: Array<FactorySummary>;
  registrations: Array<RegisteredRepository>;
}

export type RegistrationStatus = "pending" | "no_configuration" | "invalid_configuration" | "running" | "unreachable";

export interface RegisteredRepository {
  repo: string;
  status: RegistrationStatus;
  reason: string | null;
}

export interface RepositoryChoice {
  repo: string;
  registered: boolean;
}

export interface RepositoryList {
  repositories: Array<RepositoryChoice>;
  connections: number;
}

export interface ConnectStarted {
  url: string;
}

export interface RegisterRepositoryRequest {
  repo: string;
}

export type RunStateClass = "running" | "waiting" | "stopped" | "succeeded" | "rejected" | "escalated" | "cancelled";

export type NewRunRequest = { kind: "task"; issue: number } | { kind: "question"; text: string };

export interface RunSummary {
  kind?: "question";
  id: string;
  factory: string;
  issue: {
    ref: string;
    number: number;
    title: string;
    url: string;
  };
  state: string;
  stateSeq: number;
  stateClass: RunStateClass;
  startedAt: string;
  endedAt: string | null;
  fixAttempts: number;
  pr: {
    url: string;
    number: number;
  } | null;
}

export interface RunList {
  runs: Array<RunSummary>;
}

export interface RunActionResult {
  run: RunSummary;
  recorded?: boolean;
}

export interface RunDetail extends RunSummary {
  readOnly?: true;
  repo: string;
  branch: {
    name: string;
    url: string;
  } | null;
  end: RunEnd | null;
  resumeState: string | null;
  stop: RunStop | null;
  phases: Array<TimelinePhase>;
  workspace: Array<WorkspaceEvent>;
  attachments: Array<RunStakeAttachment>;
}

export type RunMilestone =
  | {
      kind: "state";
      at: string;
      from: string | null;
      to: string;
      reason: string | null;
    }
  | {
      kind: "gate_verdict";
      at: string;
      stage: string;
      name: string;
      opened: boolean;
      reason: string;
    }
  | { kind: "follow_up_discarded"; at: string; reason: null }
  | {
      kind: "pull_request";
      at: string;
      number: number;
      url: string;
    }
  | {
      kind: "comment_undelivered";
      at: string;
      stage: string;
      output: string;
      reason: string;
    };

export type RunThreadPrompt =
  | {
      kind: "question";
      stage: string;
      prompt: string;
      choices: Array<string>;
    }
  | {
      kind: "gate";
      stage: string;
      label: string;
      text: string;
    }
  | { kind: "escalation"; reason: string };

export interface RunThreadSummary {
  id: string;
  factory: string;
  runId: string;
  createdAt: string;
  run: RunSummary;
}

export interface RunThreadList {
  threads: Array<RunThreadSummary>;
}

export type ForemanAction = { name: "stop" | "cancel" | "restart" } | { name: "rewind" | "rerun"; stage: string };

export interface ForemanFollowUp {
  id: string;
  at: string;
  author: string;
  text: string;
  reply: string | null;
  answeredAt: string | null;
  failed: boolean;
  action: (ForemanAction & { decision: "applying" | "approved" | "rejected" | "expired" | "failed" | null }) | null;
}

export interface ForemanMessage {
  id: string;
  at: string;
  text: string;
}

export interface RunThreadDetail extends RunThreadSummary {
  readOnly?: true;
  milestones: Array<RunMilestone>;
  comments: Array<{ id: string; author: string; text: string; at: string }>;
  conversation?: { messages: Array<ForemanMessage>; followUps: Array<ForemanFollowUp> };
  prompt: RunThreadPrompt | null;
}

export interface RunThreadLookup {
  thread: RunThreadSummary | null;
}

export type StakeState = "learning" | "review" | "relearning" | "suspended" | "stuck" | "ready_to_throw_out";

export type StakeGrade = "again" | "hard" | "good" | "easy";

export type StakeAttachmentKind = "enforced" | "unaided";

export type StakeCheck = string | { run: string };

export interface StakeCitedLine {
  path: string;
  line: number;
}

export interface RunStakeAttachment {
  stake: string;
  kind: StakeAttachmentKind;
  rule: string;
  check: StakeCheck;
  attachedAt: string;
  grade: StakeGrade | null;
  violationCount: number | null;
  citedLines: Array<StakeCitedLine>;
  reason: string | null;
}

export interface StakeGradeHistoryEntry {
  runId: string;
  issue: {
    ref: string;
    number: number;
    title: string;
  };
  grade: StakeGrade;
  violationCount: number;
  citedLines: Array<StakeCitedLine>;
  reason: string;
  attachedAt: string;
}

export interface StakeSummary {
  name: string;
  state: StakeState;
  rule: string;
  check: StakeCheck;
  suspended: boolean;
  gapDays: number;
  easePercent: number;
  lapses: number;
  dueAt: string | null;
  grades: Array<StakeGradeHistoryEntry>;
}

export interface DeletedStakeHistory {
  name: string;
  grades: Array<StakeGradeHistoryEntry>;
}

export interface StakeList {
  stakes: Array<StakeSummary>;
  deletedStakes: Array<DeletedStakeHistory>;
}

export type WorkspaceEvent =
  | {
      kind: "push";
      at: string;
      branch: string;
      sha: string;
      url: string;
    }
  | {
      kind: "pull_request";
      at: string;
      number: number;
      url: string;
    };

export interface TimelinePhase {
  state: string;
  label: string | null;
  group: string | null;
  step: boolean;
  kind: PhaseKind;
  stays: Array<PhaseStay>;
  workers: Array<WorkerLane>;
}

export interface WorkerLane {
  worker: string;
  models: Array<string>;
  tries: Array<WorkerTry>;
}

export type TryResult = "queued" | "running" | "succeeded" | "rejected" | "failed" | "interrupted";

export interface WorkerTry {
  id: string;
  position: number;
  try: number;
  model: string | null;
  status: string;
  result: TryResult;
  startedAt: string;
  endedAt: string | null;
  outcome: unknown;
  error: string | null;
  reattaches: Array<string>;
  toolCalls: TryToolCalls | null;
}

export interface TryToolCalls {
  lines: number;
  calls: Array<ToolTick>;
  subagents: Array<SubagentRun>;
}

export interface ToolTick {
  label: string;
  line: number;
  failed: boolean;
}

export interface SubagentRun {
  id: string;
  type: string;
  description: string;
  line: number;
  endLine: number | null;
  durationMs: number | null;
  failed: boolean;
  calls: Array<ToolTick>;
}

export interface TranscriptMessage {
  kind: "message";
  id: string;
  text: string;
  line: number;
  parentId: string | null;
}

export interface TranscriptToolResult {
  text: string;
  isError: boolean;
  output: Record<string, unknown> | null;
  line: number;
}

export interface TranscriptToolCall {
  kind: "tool";
  id: string;
  name: string;
  input: Record<string, unknown>;
  summary: string;
  path: string | null;
  result: TranscriptToolResult | null;
  durationMs: number | null;
  line: number;
  parentId: string | null;
  activity: Array<TranscriptEvent>;
  subagent: { type: string; description: string } | null;
}

export interface TranscriptFinish {
  kind: "finish";
  subtype: string | null;
  isError: boolean;
  text: string | null;
  turns: number | null;
  durationMs: number | null;
  costUsd: number | null;
  line: number;
}

export type TranscriptEvent = TranscriptMessage | TranscriptToolCall | TranscriptFinish;

export interface TryTranscript {
  transcript: string | null;
  stderr: string | null;
  events: Array<TranscriptEvent>;
  lineCount: number;
}

export interface RunEnd {
  state: string;
  at: string;
  reason: string | null;
}

export interface RunStop {
  at: string;
  reason: string | null;
}

export type PhaseKind = "queued" | "work" | "wait" | "historical";

export interface PhaseStay {
  startedAt: string;
  endedAt: string | null;
  reason: string | null;
  attempt: number | null;
}

export interface ReplyRunRequest {
  stateSeq: number;
  reply: string;
}

export interface AnswerRunRequest {
  answer: string;
  stateSeq: number;
}

export interface RetryRunRequest {
  note?: string;
}

export interface StopRunRequest {
  stateSeq?: number;
}

export interface ContinueRunRequest {
  stateSeq?: number;
}

export interface CancelRunRequest {
  stateSeq?: number;
}

export type RunWorkspace = "new-worktree" | "current-checkout";

export interface RestartRunRequest {
  stateSeq?: number;
  workspace?: RunWorkspace;
}

export interface RewindRunRequest {
  step: string;
  stateSeq?: number;
  revert?: boolean;
}

export interface RerunRunRequest {
  step: string;
  stateSeq?: number;
  revert?: boolean;
}

export interface ApiError {
  error: string;
}

export interface WorkerSummary {
  name: string;
  description: string;
  workerRole: string;
  steps: Array<string>;
}

export interface WorkerList {
  workers: Array<WorkerSummary>;
}

export interface WorkerSkill {
  name: string;
  description: string;
  scope: "factory" | "worker";
}

export interface WorkerRecentTry {
  id: string;
  runId: string;
  issue: { number: number; title: string };
  state: string;
  try: number;
  model: string | null;
  result: TryResult;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
}

export interface WorkerDetail extends WorkerSummary {
  model: string;
  modelIsDefault: boolean;
  reasoningLevel: string | null;
  reasoningLevelIsDefault: boolean;
  runner: string;
  runnerIsDefault: boolean;
  skills: Array<WorkerSkill>;
  mcpServers: Array<string>;
  secrets: Array<string>;
  prompt: string;
  tries: Array<WorkerRecentTry>;
}

export interface AutomationExclusions {
  repositories: Array<string>;
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
}

export interface AutomationFilter {
  repositories: Array<string>;
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
  exclude: AutomationExclusions;
}

export interface AutomationSummary {
  name: string;
  provider: string;
  event: string;
  filter: AutomationFilter;
  instruction: string;
  runs: Array<RunSummary>;
}

export interface AutomationList {
  automations: Array<AutomationSummary>;
}

export type DefinitionKind =
  | "factory"
  | "workers"
  | "stages"
  | "automations"
  | "runners"
  | "skills"
  | "policies"
  | "stakes"
  | "scorers"
  | "benchmarks"
  | "webhooks";

export interface DefinitionFile {
  path: string;
  kind: DefinitionKind;
  notRunningYet?: string;
}

export interface DefinitionList {
  version: string;
  files: Array<DefinitionFile>;
  folderUrl: string | null;
}

export interface DefinitionFileContent {
  path: string;
  content: string;
}

export interface FactorySettings {
  targetRepository: string;
  baseBranch: string;
  maxConcurrentRuns: number;
  maxFixAttempts: number;
  maxStepRetries: number;
  pollIntervalSeconds: number;
  timeoutsMinutes: Record<string, number>;
  waitForCiChecks: boolean;
  protectedPaths: Array<string>;
  testCommand: string | null;
  gitAuthor: { name: string; email: string };
  notifications: {
    adapter: string;
    events: Array<string>;
    configured: boolean;
  };
  githubAppId: string | null;
  githubAppsUrl: string;
  allowedLogin: string;
}
