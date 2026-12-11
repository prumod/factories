# Factory

An automated software factory: Workers take issues on a target repository and deliver pull requests, by the Stages of a blueprint.

## Language

**Blueprint**:
The workflow of a factory, in `factory.yaml`: its **Scopes**, the **Stages** in them and the **Transitions** between those, beginning at the root Scope's start. The **Foreman** drives it; the core holds no workflow of its own.
_Avoid_: Pipeline, state machine, workflow (alone)

**Stage**:
One node of a **Scope**, with a name unique across the **Blueprint**. A Stage names a **Worker**, its prompt and the **Transitions** that leave it, and may hold **Gates**; a Stage that holds Stages is a nested Scope. A run is in one Stage at a time; a Rewind or Rerun targets a Stage the run has reached.
_Avoid_: Step (for the node; a step is one run of a Stage), phase (for the node), state

**Step**:
One run of a Stage, or of the core's own grading or pull-request phase. A Stage the run reaches again, by a rework, a Rewind or a Rerun, runs a new step. The Runner's sandbox, the **Harness**'s session and the Transcript all belong to one step.
_Avoid_: Stage (for one run of it)

**Transition**:
A link from a **Stage** to another Stage or to an end (`end`, `escalated`, `rejected`), with a plain-language `when` condition. The **Worker** that drives the Stage's **Scope** picks which one to take when the Stage finishes.
_Avoid_: Route, edge

**Move**:
A run's change from one state to another: into a **Stage**, a wait, a pause or an end. Taking a **Transition** causes one; so do **Stop**, **Cancel**, **Rewind** and the factory's guardrails.
_Avoid_: Transition (the Blueprint link), state change

**Scope**:
A part of the **Blueprint** with its own start and **Stages**, driven by one **Worker**. The Blueprint itself is the root Scope; a Stage that holds Stages is a nested Scope, which a run leaves only through its end.
_Avoid_: Group (sounds like a passive container), phase

**Worker**:
The role a Stage hands its work to, defined in `workers/<name>/worker.md`: a prompt, a `workerRole` and an optional model or **Harness**, **Runner** and Skills. One Worker can serve several Stages.
_Avoid_: Agent (for the definition), actor, bot

**Foreman**:
The one **Worker** that drives the root **Scope** of the **Blueprint**: it takes each run in and picks which **Transition** to take after each top-level **Stage**. A factory has exactly one.
_Avoid_: Coordinator (Warp's separate optional agent), orchestrator, main agent

**Runner**:
The sandbox a Stage's step runs in, defined in `runners/<name>.yaml`: image, shape and setup commands.
_Avoid_: Sandbox (for the definition), executor, harness

**Harness**:
The program that runs a **Worker**'s agent session in a **Step**, such as Claude Code, Codex or `agy`. Each one writes its **Transcript** in its own line format.
_Avoid_: Agent provider (reads as the model's company), provider (alone; a trigger's event source), runner, backend

**Transcript**:
The record a **Harness** keeps of one step run, stored as one file of lines. A resumed step appends each session's output to the same file.
_Avoid_: Log, session file

**Orchestrator**:
The factory's one backend process, run as the `factory` service. It runs one engine per factory definition, starts each **Step** in its **Runner**'s sandbox, watches the agent there, and serves the dashboard.
_Avoid_: Foreman (the Worker that drives the Blueprint), coordinator, engine (one per definition), factory (for the process)

**Orchestrator restart**:
The **Orchestrator** stopping and starting again while runs are in flight, from a deploy, a crash or a container restart, with no Owner or Member acting on a run.
_Avoid_: Restart (alone; that is the run action), redeploy, recovery

**Re-attach**:
The **Orchestrator** taking back a running **Step** whose agent kept working in its sandbox after the Orchestrator lost contact with it, through an **Orchestrator restart** or an OpenSandbox restart. The step continues as the same try.
_Avoid_: Resume (a step coming back after a wait), continue (the run action), adopt, reconnect

**Rule**:
A pattern to follow or a constraint to respect in Worker work. A rule says nothing about how long it applies.
_Avoid_: Imposition, enforcement

**Stake**:
A rule that is enforced for a while and thrown out once it is no longer needed.
_Avoid_: Rule (for the temporary case), imposition, enforcement

**Attachment**:
One stake attached to one run, either enforced or unaided.

**Enforced attachment**:
An attachment whose rule is in the run's Worker context. It is how the codebase memorizes the rule.
_Avoid_: Enforced run

**Unaided attachment**:
An attachment whose rule is not in the run's Worker context, and whose output is checked against the rule. It is an active recall.
_Avoid_: Unaided run

**Queue**:
The stakes that are due, waiting for their factory's next run. That run takes all of them.

**Violation**:
One place where a run's output breaks a rule. A rule checked as yes/no has at most one violation per run.
_Avoid_: Error, mistake

**Grade**:
The result of an unaided attachment: Again, Hard, Good or Easy. Any violation makes it Again; the other three say how much effort following the rule took.
_Avoid_: Score, verdict

**Lapse**:
An unaided attachment graded Again.
_Avoid_: Failure, relapse, drift

**Stuck stake**:
A stake that has lapsed too many times to keep attaching, and waits for a human to rewrite it, make it a permanent rule, or throw it out.
_Avoid_: Leech, failing stake

**Suspended stake**:
A stake a human has paused: it attaches to no run until a human resumes it. It says nothing about how well the stake was holding.
_Avoid_: Paused stake, stuck stake (for a pause by choice)

**Code host**:
The service that holds a repository's code and where the factory opens pull requests, such as GitHub. A factory can work with more than one kind of code host.
_Avoid_: Git provider, provider (alone), forge, platform

**Code host connection**:
One account on a Code host that has allowed the factory's App to see its repositories. The owner connects it from the dashboard, and the factory stores it. Each connection gives the factory its own token. A connection reaches repositories; it does not make them run.
_Avoid_: Integration, link, installation (alone)

**Factory repo**:
A repository registered with the factory whose default branch holds `.prumod-factory/factory.yaml`. That folder defines one factory. Only registered repositories run, even when the Code host connection could reach more.
_Avoid_: Definitions repo (for a registered repository), config repo

**Registration**:
The owner's act of adding a repository to the factory, and the stored record of it. It writes nothing to the repository. Registering is what lets a repository become a Factory repo; reaching it through a Code host connection is not enough.
_Avoid_: Enrolment, onboarding, discovery, import

**Owner**:
The one signed-in person the deployment's allowed login names. The owner runs the factory: only the owner may register a repository, connect a Code host account, and approve or deny Access requests.
_Avoid_: Admin, operator (alone), tenant

**Member**:
A signed-in person the owner approved. A member can do everything the owner can do except register repositories, connect Code host accounts, and approve or deny Access requests.
_Avoid_: User (alone), collaborator

**Access request**:
The record made when a signed-in person who is not the owner asks to use the dashboard. It is pending until the owner approves or denies it.
_Avoid_: Invite, application, signup

**Stop**:
An Owner or Member action on a queued, active, or waiting run that stops any active sandbox, marks running or pending steps as interrupted, records the run's current Stage or wait as its resume target, and pauses the run in `STOPPED`. It makes no Code host issue or pull request mutations.
_Avoid_: Pause, halt, kill

**Continue**:
An Owner or Member action on a `STOPPED` or `ESCALATED` run that resumes execution from its recorded resume target (clearing that target on transition) so the scheduler drives that Stage on the next tick. It makes no Code host issue or pull request mutations.
_Avoid_: Resume, unpause, retry (for resuming a stopped or escalated run)

**Cancel**:
An Owner or Member action on any non-terminal run (including `STOPPED` and `ESCALATED`) that stops any active sandbox, marks running or pending steps as interrupted, and moves the run into the permanent terminal `CANCELLED` state. A cancelled run is excluded from open runs and cannot be resumed with Continue. It makes no Code host issue or pull request mutations.
_Avoid_: Abort, terminate, kill

**Workspace**:
The branch of the target repository that a run's Workers change, with the checkout of it. A run starts in a Workspace of its own: a new `factory/` branch, named for the issue and the run, that begins at the base branch. A new run starts in an earlier run's Workspace only when a person chooses it (New run on this branch) or the factory's `runs.new.workspace` is `current-checkout`. State made by one run (commits, pull requests) then reaches the next; otherwise it does not.
_Avoid_: Worktree (a Git term; a Workspace is not a Git worktree), run branch, checkout (alone)

**Restart**:
An Owner or Member action on any run (regardless of state, Code host triggers, or open pull requests) that cancels the current run if it is non-terminal and creates a new run for the same issue from the start of the **Blueprint** using the stored ticket snapshot. The new run's Workspace is set by the factory's `runs.new.workspace`: a Workspace of its own (`new-worktree`, the default) or the restarted run's (`current-checkout`). It makes no Code host issue or pull request mutations. Restart retires the old Retry concept.
_Avoid_: Retry (retired in favor of Restart), rerun (for starting a new run from scratch)

**New run on this branch**:
A Restart that always starts the new run in the restarted run's Workspace, whatever `runs.new.workspace` says. It is available on a run that has a branch.
_Avoid_: Continue (that resumes the same run), restart on branch

**Rewind**:
An Owner or Member action on a run that has reached a Stage (its history keeps that Stage) that stops any active sandbox, marks running or pending steps as interrupted, records that Stage as the resume target, and pauses the run in `STOPPED`. Run history and Transcripts are kept. It makes no Code host issue or pull request mutations.
_Avoid_: Undo, go back

**Rerun**:
An Owner or Member action on a run that has reached a Stage that stops any active sandbox, marks running or pending steps as interrupted, and transitions the run directly to that Stage, which runs again. Run history and Transcripts are kept. It makes no Code host issue or pull request mutations.
_Avoid_: Retry (for a Stage the run already left), restart (Restart is Cancel-and-Restart, not this)

**Gate**:
A pause inside a **Stage**, declared in the **Blueprint** with what to ask a person and the answers it expects. It opens when its condition holds, or when the Stage's work is done if it has none. The person's reply then informs which **Transition** the driving **Worker** takes.
_Avoid_: Approval request (retired: a planned approval is a Gate), approval gate, plan approval, sign-off, needs info

**Question**:
A request an agent makes during a Stage for a person to choose one of the options the agent wrote, or to answer in free text. The run waits in the state `AWAIT_ANSWER` until a person answers. The answer goes back to the asking Stage, whose Worker picks the next step. If no one answers within 7 days, the run ends in `ESCALATED`.
_Avoid_: Gate (declared in the Blueprint ahead of time), approval request (retired: an unplanned approval is a Question), needs info (the retired `NEEDS_INFO`), clarification

**Rework limit**:
The number of times the work may go back to a Stage for another pass, counted per Stage, before the run ends in `ESCALATED`. A **Gate** reply or a **Question** answer that sends the work back, and a failed verify, all count against the limit of the Stage the work returns to.
_Avoid_: Fix attempt, retry, revision, attempt, round

**Revert**:
An explicit, opt-in toggle (off by default) on Rewind and Rerun that resets the run's `factory/` branch to the target Stage's baseline commit (or the run's initial base branch commit for Stages reached before any commit was pushed) and force-pushes it through the push broker, enforcing the `factory/` branch prefix and protected-path policy even when a pull request is already open. When toggled off or when the run has no branch, the remote branch is left untouched. It makes no Code host issue or pull request mutations.
_Avoid_: Reset (alone), force-push (for the dashboard toggle), rollback
