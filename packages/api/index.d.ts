/**
 * The dashboard API's responses (apps/backend/src/dashboard.ts), as apps/browser reads them.
 * Every endpoint lives under DASHBOARD_API (/api/dashboard). Without a session each answers 401 with ApiError.
 */

/** Who a signed-in user is: the deployment's owner, or a member the owner approved. */
export type UserRole = "owner" | "member";

/** GET /api/dashboard/me: the signed-in GitHub user. */
export interface CurrentUser {
  login: string;
  /** The user's GitHub display name; their login when they have none. */
  name: string;
  avatarUrl: string;
  role: UserRole;
}

export type AccessRequestStatus = "pending" | "approved" | "denied";

/** One non-owner GitHub user's request to use the dashboard. */
export interface AccessRequest {
  login: string;
  name: string;
  avatarUrl: string;
  status: AccessRequestStatus;
  /** ISO 8601. */
  requestedAt: string;
  /** ISO 8601; null while pending. */
  decidedAt: string | null;
}

/** GET /api/dashboard/access-requests: every pending, approved and denied request. */
export interface AccessRequestList {
  requests: Array<AccessRequest>;
}

/** GET /api/dashboard/factory: the loaded factory definition's identity. */
export interface FactorySummary {
  /** `name` in factory.yaml: the factory's key in URLs and on its runs. */
  name: string;
}

/** Every factory the dashboard's process runs, and every repository the owner registered (GET /factories). */
export interface FactoryList {
  factories: Array<FactorySummary>;
  registrations: Array<RegisteredRepository>;
}

/**
 * What a registered repository is: `pending` until the factory has looked at it, `no_configuration` when its default
 * branch's `factory.yaml` is missing, `invalid_configuration` when the folder fails validation or clashes with a running
 * factory's name or chat role (`reason` is the first problem), `running` when its factory runs in the process, and
 * `unreachable` when GitHub could not be asked.
 */
export type RegistrationStatus = "pending" | "no_configuration" | "invalid_configuration" | "running" | "unreachable";

/** One registered repository (`owner/name`) and its status; `reason` is set for `invalid_configuration` and `unreachable`. */
export interface RegisteredRepository {
  repo: string;
  status: RegistrationStatus;
  reason: string | null;
}

/** One repository the connected GitHub accounts let the factory see. */
export interface RepositoryChoice {
  repo: string;
  /** Already registered: it cannot be chosen again. */
  registered: boolean;
}

/** Every repository the connected GitHub accounts let the factory see, read from GitHub now (GET /repositories). */
export interface RepositoryList {
  repositories: Array<RepositoryChoice>;
  /** How many GitHub accounts are connected. With none, the owner connects one first. */
  connections: number;
}

/** POST /connections and POST /connections/sync: the owner starts connecting or syncing GitHub accounts. */
export interface ConnectStarted {
  /** The URL to send the browser to (GitHub's install page, or the local sync sign-in). */
  url: string;
}

/** POST /repositories: register one of the listed repositories. */
export interface RegisterRepositoryRequest {
  repo: string;
}

/** What a run is doing, in the words the Runs list shows: the machine's states grouped by what the operator should do. */
export type RunStateClass = "running" | "waiting" | "stopped" | "succeeded" | "rejected" | "escalated" | "cancelled";

/** One row of the Runs list. */
export interface RunSummary {
  id: string;
  /** The factory (`name` in factory.yaml) whose engine owns the run. */
  factory: string;
  issue: {
    /** `owner/repo#12` */
    ref: string;
    number: number;
    title: string;
    /** The issue on GitHub. */
    url: string;
  };
  /** The run's state: a blueprint Stage's ID (e.g. `implement`) or a core state (e.g. `OPEN_PR`). */
  state: string;
  /**
   * How many moves the run has made: a gate (a plan waiting for approval) is named by it. Approve and
   * request-changes carry the `stateSeq` the operator saw, so a decision never lands on a newer plan.
   */
  stateSeq: number;
  stateClass: RunStateClass;
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601: when the run ended; null while it goes on. */
  endedAt: string | null;
  /** How many times a verify Stage sent the run back to an implement Stage. */
  fixAttempts: number;
  /** The PR on GitHub, once one is open. */
  pr: {
    url: string;
    /** The PR's number in the target repository. */
    number: number;
  } | null;
}

/** GET /api/dashboard/runs: every run, newest first. */
export interface RunList {
  runs: Array<RunSummary>;
}

/**
 * POST /api/dashboard/runs/:id/{answer,approve,retry}: an operator action, run through the engine.
 * `run` is the run as it is after the action: the resumed run, or the new run a retry started.
 * Refused with ApiError: 404 no such run, 409 the run is not in a state the action applies to,
 * 400 a request body the action cannot take.
 */
export interface RunActionResult {
  run: RunSummary;
  /**
   * Answer, and retry with a note: whether the operator's words were also posted on the issue, the
   * record GitHub keeps. false: the action took effect but the post failed, so the issue lacks it.
   * Absent for approve and for a retry without a note: nothing to record.
   */
  recorded?: boolean;
}

/** GET /api/dashboard/runs/:id: one run, for its page. 404 when there is no such run. */
export interface RunDetail extends RunSummary {
  /** The repository the run works on, `owner/repo`. */
  repo: string;
  /** The run's branch on GitHub, once it has one. */
  branch: {
    name: string;
    url: string;
  } | null;
  /** The terminal state (DONE, REJECTED, ESCALATED, or CANCELLED) the run ended in; null for any other state. */
  end: RunEnd | null;
  /** The state Continue will resume this run into (set when STOPPED or ESCALATED); null otherwise. */
  resumeState: string | null;
  /** Present when the run is STOPPED: when it stopped and why. */
  stop: RunStop | null;
  /** One entry per phase (Stage or core state) the run entered, in the order it first entered them. */
  phases: Array<TimelinePhase>;
  /** What left the sandbox for GitHub, oldest first: the run branch's pushes and the PR's opening. */
  workspace: Array<WorkspaceEvent>;
  /** The stakes attached to this run (enforced or unaided), by stake name, with grades once graded. */
  attachments: Array<RunStakeAttachment>;
}

/** One curated event of a run, derived from its recorded states and PR whenever its thread is read. */
export type RunMilestone =
  | {
      kind: "state";
      at: string;
      /** The state the run left; null for the state it started in. */
      from: string | null;
      to: string;
      /** Why the run moved, as the engine recorded it (redacted). */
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
      /** A Stage's `comment` output that the Code host refused for good: the run went on without it. */
      kind: "comment_undelivered";
      at: string;
      stage: string;
      output: string;
      reason: string;
    };

/**
 * What a run needs from a person right now, derived from its records whenever its thread is read:
 * the questions the triage Stage asked, the plan waiting for approval, a Worker's Question, or why the run escalated. All text is redacted.
 */
export type RunThreadPrompt =
  | { kind: "needs_info"; questions: Array<string> }
  | {
      /** A Worker's Question (AWAIT_ANSWER): `stage` asked it; the answer is one of `choices` (none: free text only) or free text. */
      kind: "question";
      stage: string;
      prompt: string;
      choices: Array<string>;
    }
  | {
      /** A Worker's Approval request (AWAIT_APPROVAL): `stage` asked for approval of `approvalKind` with `text`. */
      kind: "approval_request";
      stage: string;
      approvalKind: string;
      text: string;
    }
  | {
      kind: "plan_approval";
      plan: {
        summary: string;
        steps: Array<string>;
        files: Array<string>;
        tests: Array<string>;
        risk: string;
        riskReason: string | null;
      };
    }
  | {
      /** A blueprint gate: `text` is what the gate asks (its instructions, or the reason the run entered it), `routes` are its buttons. */
      kind: "gate";
      stage: string;
      label: string;
      text: string;
      routes: Array<{ to: string; when: string; label: string | null }>;
    }
  | { kind: "escalation"; reason: string };

/** A Run Thread: the one conversation (0..1) bound to a run of a factory. */
export interface RunThreadSummary {
  id: string;
  factory: string;
  runId: string;
  createdAt: string;
  run: RunSummary;
}

/** GET /api/dashboard/factories/:factory/threads: the factory's Run Threads, newest first. */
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

/** GET /api/dashboard/factories/:factory/threads/:threadId: a thread with its run's milestones. 404 when the factory has no such thread. */
export interface RunThreadDetail extends RunThreadSummary {
  milestones: Array<RunMilestone>;
  conversation?: { messages: Array<ForemanMessage>; followUps: Array<ForemanFollowUp> };
  /** The gate the run waits at (NEEDS_INFO, AWAIT_PLAN_APPROVAL, AWAIT_ANSWER, AWAIT_APPROVAL, or a blueprint gate) or its escalation; null in any other state. */
  prompt: RunThreadPrompt | null;
}

/** GET /api/dashboard/factories/:factory/runs/:runId/thread: the run's thread, if it has one. 404 when the factory has no such run. */
export interface RunThreadLookup {
  thread: RunThreadSummary | null;
}

/** A stake's derived lifecycle state. */
export type StakeState = "learning" | "review" | "relearning" | "suspended" | "stuck" | "ready_to_throw_out";

/** The result of an unaided attachment. */
export type StakeGrade = "again" | "hard" | "good" | "easy";

/** How a stake attaches to a run. */
export type StakeAttachmentKind = "enforced" | "unaided";

/** A stake's check: a criterion for the grader (string) or a command (`{ run }`). */
export type StakeCheck = string | { run: string };

/** One line of a run's head commit that breaks a rule. */
export interface StakeCitedLine {
  path: string;
  line: number;
}

/** One stake attached to a run, as recorded when the run took it. */
export interface RunStakeAttachment {
  stake: string;
  kind: StakeAttachmentKind;
  /** The rule text when the run took the stake, redacted. */
  rule: string;
  /** The stake's check when the run took the stake, redacted. */
  check: StakeCheck;
  /** ISO 8601: when the run took the stake. */
  attachedAt: string;
  /** The grader's grade for an unaided attachment; null on enforced attachments or before grading. */
  grade: StakeGrade | null;
  violationCount: number | null;
  citedLines: Array<StakeCitedLine>;
  reason: string | null;
}

/** One graded unaided attachment in a stake's history, newest first. */
export interface StakeGradeHistoryEntry {
  runId: string;
  issue: {
    /** `owner/repo#12` */
    ref: string;
    number: number;
    title: string;
  };
  grade: StakeGrade;
  violationCount: number;
  citedLines: Array<StakeCitedLine>;
  reason: string;
  /** ISO 8601: when the run took the stake. */
  attachedAt: string;
}

/** One active stake of a factory, with its derived state, schedule and grade history. */
export interface StakeSummary {
  /** The file name under stakes/ without `.md`. */
  name: string;
  state: StakeState;
  /** The rule text from the stake file, redacted. */
  rule: string;
  /** The stake's check, redacted. */
  check: StakeCheck;
  suspended: boolean;
  /** In review (or carried into relearning): the gap in whole days. */
  gapDays: number;
  easePercent: number;
  lapses: number;
  /** ISO 8601: next due time, or null when stuck (waits until edited) or not yet scheduled (due on the next run). */
  dueAt: string | null;
  /** Graded unaided attachments of this stake, newest first. */
  grades: Array<StakeGradeHistoryEntry>;
}

/** A stake whose file was removed from the definition, keeping its past grades. */
export interface DeletedStakeHistory {
  name: string;
  /** Graded unaided attachments of this stake, newest first. */
  grades: Array<StakeGradeHistoryEntry>;
}

/** GET /api/dashboard/factories/:factory/stakes: active stakes with schedules and grades, plus deleted stakes that have grade history. */
export interface StakeList {
  stakes: Array<StakeSummary>;
  deletedStakes: Array<DeletedStakeHistory>;
}

/** A marker on the timeline's workspace lane. */
export type WorkspaceEvent =
  | {
      kind: "push";
      /** ISO 8601. */
      at: string;
      branch: string;
      sha: string;
      /** The pushed commit on GitHub. */
      url: string;
    }
  | {
      kind: "pull_request";
      /** ISO 8601: when the factory opened the PR. */
      at: string;
      number: number;
      url: string;
    };

/** A phase of the run's timeline: a state the run entered, and each time it stayed there. */
export interface TimelinePhase {
  /** The state of the machine: a blueprint leaf Stage's ID (its dot path when nested, e.g. `work.implement`), a core phase or a wait (OPEN_PR, NEEDS_INFO). */
  state: string;
  /** The Stage's label in the blueprint (its own ID when it declares none); null when the state is no Stage. */
  label: string | null;
  /** The immediate Scope's display name or name in 0.1, the parent Stage's ID in v1alpha2, or null outside a nested Stage. */
  group: string | null;
  /** True for a step state (a leaf Stage, GRADE, OPEN_PR): Rewind and Rerun can target it once the run reached it. */
  step: boolean;
  /** Who the run waits for there: the queue (RECEIVED), a Worker (work) or a human (NEEDS_INFO, AWAIT_PLAN_APPROVAL). */
  kind: PhaseKind;
  /** Oldest first. */
  stays: Array<PhaseStay>;
  /** One sub-lane per Worker (and model) that worked in the phase, by its first try. */
  workers: Array<WorkerLane>;
  /** True on a gate Stage's rows: its wait for a person, and its routing Worker's row after a reply. Absent on every other row. */
  gate?: true;
}

/** A Worker's sub-lane under a phase: every try of its steps there, from the steps table. */
export interface WorkerLane {
  /** The Worker's name in the loaded definition; the step's role when the definition has no Worker for it. */
  worker: string;
  /** Every model its tries ran on, in the order first used. */
  models: Array<string>;
  /** Oldest first. */
  tries: Array<WorkerTry>;
}

/**
 * How a try ended, as the timeline colours it: rejected is a verify Stage's try whose verdict did not pass;
 * interrupted is a try the engine stopped (restart, the run moved on).
 */
export type TryResult = "queued" | "running" | "succeeded" | "rejected" | "failed" | "interrupted";

/** One try of a step (a steps row). Its stored text arrives redacted. */
export interface WorkerTry {
  /** The step's id: the run page's `try` search parameter. */
  id: string;
  /** Where it stands in its lane: 1 for the Worker's first try in the phase, across every stay. */
  position: number;
  /** The try's number within its step (1 for the first, more after retries). */
  try: number;
  /** The model the step ran on. */
  model: string | null;
  /** The step's status: pending, running, succeeded, failed or interrupted. */
  status: string;
  result: TryResult;
  /** ISO 8601: when it started, or when it was created if it has not started yet. */
  startedAt: string;
  /** ISO 8601; null while it runs. */
  endedAt: string | null;
  /** The step's result as stored: the plan, the verdict or the implement result. */
  outcome: unknown;
  error: string | null;
  /** ISO 8601, oldest first: when each Orchestrator restart re-attached the try to its sandbox. */
  reattaches: Array<string>;
  /** The tool calls its stored transcript records; null when it stored none (yet), or one too large to read. */
  toolCalls: TryToolCalls | null;
}

/**
 * The tool calls of a try's transcript, for the timeline: computed by the backend, so drawing ticks
 * never needs the whole transcript. Positions are line numbers: assistant lines carry no time.
 */
export interface TryToolCalls {
  /** How many lines the transcript has. */
  lines: number;
  /** The calls the try's agent made itself, in order. */
  calls: Array<ToolTick>;
  /** The subagents the agent started, in order. */
  subagents: Array<SubagentRun>;
}

export interface ToolTick {
  /** The tool and what it did: "Bash: npm test". */
  label: string;
  /** The line of its call (0-based). */
  line: number;
  failed: boolean;
}

/** A subagent the agent started with a tool call (Task, Agent). */
export interface SubagentRun {
  /** The call's id. */
  id: string;
  /** Explore, general-purpose... */
  type: string;
  description: string;
  /** The line of the call that started it, and of its answer (null: none recorded). */
  line: number;
  endLine: number | null;
  /** How long it ran, when Claude Code recorded it. */
  durationMs: number | null;
  failed: boolean;
  /** The calls it made, in order. */
  calls: Array<ToolTick>;
}

export interface TranscriptMessage {
  kind: "message";
  id: string;
  text: string;
  /** The line it starts on (0-based). */
  line: number;
  /** The id of the subagent call it belongs to, as its line names it; null for the agent's own. */
  parentId: string | null;
}

export interface TranscriptToolResult {
  text: string;
  isError: boolean;
  /** The Harness's structured output for the call, when it recorded one. */
  output: Record<string, unknown> | null;
  line: number;
}

export interface TranscriptToolCall {
  kind: "tool";
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** What the call did, in one line, with paths relative to the repository: "npm test", "src/a.ts". */
  summary: string;
  /** The file it worked on, relative to the repository; null when it named none. */
  path: string | null;
  result: TranscriptToolResult | null;
  durationMs: number | null;
  line: number;
  parentId: string | null;
  /** What a subagent did: its messages and calls, in order. */
  activity: Array<TranscriptEvent>;
  /** Set when this call started a subagent. */
  subagent: { type: string; description: string } | null;
}

/** The end of one session: a resumed step's file holds one per session. */
export interface TranscriptFinish {
  kind: "finish";
  /** How the session ended, as the Harness names it; null when it recorded none. */
  subtype: string | null;
  isError: boolean;
  /** The session's final text; null when the Harness recorded none. */
  text: string | null;
  turns: number | null;
  durationMs: number | null;
  costUsd: number | null;
  line: number;
}

export type TranscriptEvent = TranscriptMessage | TranscriptToolCall | TranscriptFinish;

/**
 * GET /api/dashboard/runs/:id/tries/:tryId/transcript: what the agent wrote during one try, as the
 * factory stored it (already redacted), and the events the backend read from it. The files are written
 * when the try ends, so a running try has none yet. The size limit applies to the stored file.
 * 404 when the run has no such try.
 */
export interface TryTranscript {
  /** The Harness's lines (one JSON message per line), unchanged; null when the try stored no transcript. */
  transcript: string | null;
  /** The agent's stderr, unchanged; null when it wrote none. */
  stderr: string | null;
  /** The agent's own events, in order; a subagent's are nested in its call's `activity`. Empty without a transcript. */
  events: Array<TranscriptEvent>;
  /** How many lines the transcript has: the count the raw view and the ticks share. */
  lineCount: number;
}

/** The terminal move that ended a run. */
export interface RunEnd {
  /** DONE, REJECTED, ESCALATED, or CANCELLED. */
  state: string;
  /** ISO 8601. */
  at: string;
  /** Why the run ended. */
  reason: string | null;
}

/** When and why a run was stopped (moved to STOPPED). */
export interface RunStop {
  /** ISO 8601. */
  at: string;
  /** Why the run stopped. */
  reason: string | null;
}

export type PhaseKind = "queued" | "work" | "wait";

/** One stay in a phase: from the move into it to the next move (consecutive run_states rows). */
export interface PhaseStay {
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601; null while the run is still there. */
  endedAt: string | null;
  /** Why the run moved into the phase, as the engine recorded it. */
  reason: string | null;
  /** The step's try this move started, when the engine recorded one. */
  attempt: number | null;
}

/** The body of POST /api/dashboard/runs/:id/route: the route button of the gate the run waits at, by its target Stage. */
export interface RouteRunRequest {
  stateSeq: number;
  route: string;
}

/** The body of POST /api/dashboard/runs/:id/reply: a free-text reply at the gate the run waits at. */
export interface ReplyRunRequest {
  stateSeq: number;
  reply: string;
}

/**
 * The body of POST /api/dashboard/runs/:id/answer: the answer to the run's NEEDS_INFO questions or to its Worker's
 * Question (AWAIT_ANSWER: one of its choices, or free text), and the run's `stateSeq` when the operator saw them; a run
 * that has moved since refuses with 409.
 */
export interface AnswerRunRequest {
  answer: string;
  stateSeq: number;
}

/**
 * The body of POST /api/dashboard/runs/:id/approve: the gate whose plan or approval request the operator saw. `stateSeq` is
 * the run's `stateSeq` as the page showed it; a run that has moved since refuses with 409, and nothing changes.
 */
export interface ApproveRunRequest {
  stateSeq: number;
}

/**
 * The body of POST /api/dashboard/runs/:id/decline: the note explaining why an AWAIT_APPROVAL request was declined,
 * and the run's `stateSeq` when the operator saw it; a run that has moved since refuses with 409.
 */
export interface DeclineRunRequest {
  stateSeq: number;
  note: string;
}

/**
 * The body of POST /api/dashboard/runs/:id/request-changes: what the operator wants changed in the plan
 * of an AWAIT_PLAN_APPROVAL run, and the gate (`stateSeq`, as for approve) of the plan it is about.
 */
export interface RequestChangesRunRequest {
  stateSeq: number;
  feedback: string;
}

/** The body of POST /api/dashboard/runs/:id/retry: an optional note for the Workers of the new run. */
export interface RetryRunRequest {
  note?: string;
}

/** The optional body of POST /api/dashboard/runs/:id/stop: optimistic concurrency guard on stateSeq. */
export interface StopRunRequest {
  stateSeq?: number;
}

/** The optional body of POST /api/dashboard/runs/:id/continue: optimistic concurrency guard on stateSeq. */
export interface ContinueRunRequest {
  stateSeq?: number;
}

/** The optional body of POST /api/dashboard/runs/:id/cancel: optimistic concurrency guard on stateSeq. */
export interface CancelRunRequest {
  stateSeq?: number;
}

/**
 * Where a new run starts: `new-worktree` on a new branch of its own from the base branch, `current-checkout` on the branch
 * of the run it follows. Set for a factory by `runs.new.workspace` in factory.yaml.
 */
export type RunWorkspace = "new-worktree" | "current-checkout";

/** The optional body of POST /api/dashboard/runs/:id/restart: optimistic concurrency guard on stateSeq, and the new run's Workspace (default: the factory's `runs.new.workspace`). */
export interface RestartRunRequest {
  stateSeq?: number;
  workspace?: RunWorkspace;
}

/** Rewind: the run goes to STOPPED and resumes at `step`, a state the run reached. */
export interface RewindRunRequest {
  step: string;
  stateSeq?: number;
  /** When true and the run has a branch, reset and force-push the factory/ branch to `step`'s baseline commit. Defaults to false. */
  revert?: boolean;
}

/** Rerun: the run starts `step`, a state it reached, at once. */
export interface RerunRunRequest {
  step: string;
  stateSeq?: number;
  /** When true and the run has a branch, reset and force-push the factory/ branch to `step`'s baseline commit. Defaults to false. */
  revert?: boolean;
}

/**
 * One message of a chat thread, as assistant-ui's ThreadHistoryAdapter appends it
 * (ExportedMessageRepositoryItem) in JSON: the body of POST /api/dashboard/chat/history/:threadId
 * (204). `message` is a ThreadMessage with `createdAt` as an ISO string; the client revives it as a
 * Date on load. Appending an id again replaces that message and keeps its place.
 */
export interface ChatHistoryItem {
  message: { id: string; [key: string]: unknown };
  parentId: string | null;
  runConfig?: Record<string, unknown>;
}

/**
 * GET /api/dashboard/chat/history/:threadId: what the ThreadHistoryAdapter's `load` returns
 * (ExportedMessageRepository). Oldest first; `headId` is the last message's id, null for a thread
 * with none. A thread belongs to the signed-in login. A thread id is 1 to 128 of [A-Za-z0-9_-]; any
 * other answers 400.
 */
export interface ChatHistory {
  headId: string | null;
  messages: Array<ChatHistoryItem>;
}

/** The body of every error response. */
export interface ApiError {
  error: string;
}

/** One Worker of the definition, for the Workers list. */
export interface WorkerSummary {
  /** The directory name under workers/. */
  name: string;
  description: string;
  /** FOREMAN, SPEC, IMPLEMENT, REVIEW... */
  workerRole: string;
  /** The states whose step this Worker runs (Stage IDs, and GRADE), in blueprint order. */
  steps: Array<string>;
}

/** GET /api/dashboard/workers: the foreman first, then the other Workers in blueprint order. */
export interface WorkerList {
  workers: Array<WorkerSummary>;
}

export interface WorkerSkill {
  name: string;
  description: string;
  /** "factory": skills/ (every Worker has it); "worker": workers/<name>/skills (this Worker only; it replaces the factory skill of the same name). */
  scope: "factory" | "worker";
}

/** A try of a Worker in some run. */
export interface WorkerRecentTry {
  id: string;
  runId: string;
  issue: { number: number; title: string };
  /** The state of the step: a Stage ID, or GRADE. */
  state: string;
  try: number;
  model: string | null;
  result: TryResult;
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601; null while it runs. */
  endedAt: string | null;
  error: string | null;
}

/** GET /api/dashboard/workers/:name: one Worker's configuration. 404 when the definition has no such Worker. */
export interface WorkerDetail extends WorkerSummary {
  model: string;
  /** The Worker does not set its model: it comes from workerDefaults in factory.yaml. */
  modelIsDefault: boolean;
  /** Claude Code's --effort; null: Claude Code's default. */
  effort: string | null;
  effortIsDefault: boolean;
  runner: string;
  runnerIsDefault: boolean;
  skills: Array<WorkerSkill>;
  /** The MCP servers the Worker has; the factory configures none today. */
  mcpServers: Array<string>;
  /** The names of the secrets that enter the Worker's sandbox. Never their values. */
  secrets: Array<string>;
  prompt: string;
  /** Its latest tries across runs, newest first. */
  tries: Array<WorkerRecentTry>;
}

/** The values a trigger filter excludes (`not_in`): each list is empty when the filter excludes nothing. */
export interface AutomationExclusions {
  repositories: Array<string>;
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
}

/** One trigger filter of an automation: the values each field lists (`in`, or a plain list), and the ones `exclude` rules out. An empty list restricts nothing. */
export interface AutomationFilter {
  repositories: Array<string>;
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
  exclude: AutomationExclusions;
}

export interface AutomationSummary {
  /** The directory name under automations/. */
  name: string;
  /** e.g. "github". */
  provider: string;
  /** e.g. "issue_assigned". */
  event: string;
  filter: AutomationFilter;
  /** What the foreman receives. */
  instruction: string;
  /** The runs that recorded this automation as the one that started them (runs.automation), newest first. */
  runs: Array<RunSummary>;
}

/** GET /api/dashboard/automations */
export interface AutomationList {
  automations: Array<AutomationSummary>;
}

/** The kinds the Definition screen groups files by, in display order: the top of each file's path. */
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
  /** Relative to the definition directory, with `/`. Also the file's id. */
  path: string;
  kind: DefinitionKind;
  /** Set when the file holds a spec feature the factory loads but does not run yet (`scorer`, `benchmark`, `webhook`, `integrations`); the dashboard badges it "not running yet". */
  notRunningYet?: string;
}

/** GET /api/dashboard/definition: the loaded definition's files, its version and where it lives on GitHub. */
export interface DefinitionList {
  /** The factory_version runs record: a hash of the definition and the core code. */
  version: string;
  files: Array<DefinitionFile>;
  /** The GitHub page of the definition's folder at the commit the factory runs; null when the definition was not fetched from GitHub (it came from the image). */
  folderUrl: string | null;
}

/** GET /api/dashboard/definition/file?path=<DefinitionFile.path>: one file, redacted. 404 for a path the definition does not list, 413 for a file too large to show. */
export interface DefinitionFileContent {
  path: string;
  content: string;
}

/** GET /api/dashboard/settings: the factory's own settings. Text is redacted; no secret value is in it, only whether one is set. */
export interface FactorySettings {
  /** `owner/name` */
  targetRepository: string;
  baseBranch: string;
  maxConcurrentRuns: number;
  maxFixAttempts: number;
  maxStepRetries: number;
  pollIntervalSeconds: number;
  /** Minutes a step may stay in a state, by state. */
  timeoutsMinutes: Record<string, number>;
  /** Minutes a gate may wait for a person, by gate Stage ID (the run's state is `gate:<ID>`). A gate not listed has no limit. */
  gateTimeoutsMinutes: Record<string, number>;
  /** Plan risks that wait for a human's approval; empty: plans never wait. */
  planApprovalRisks: Array<string>;
  waitForCiChecks: boolean;
  protectedPaths: Array<string>;
  /** null when the definition sets none. */
  testCommand: string | null;
  gitAuthor: { name: string; email: string };
  notifications: {
    /** e.g. "slack" */
    adapter: string;
    events: Array<string>;
    /** Whether the notifier's webhook URL is set in the deployment. The URL itself is never sent. */
    configured: boolean;
  };
  /** The GitHub App the factory acts as; its id only, never its private key or client secret. null when the deployment has none. */
  githubAppId: string | null;
  /** Where the operator finds the App's page: the GitHub account's GitHub Apps settings. */
  githubAppsUrl: string;
  /** The one GitHub login that may sign in. */
  allowedLogin: string;
}
