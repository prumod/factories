# A run starts in a Workspace of its own

Each run works on its own branch, `factory/issue-<n>-<slug>-<run id>`, started from the base branch, so nothing a run made (commits, a pull request, evidence) reaches another run. Until 2026-11-28 the branch was named for the issue alone and every run for an issue continued the previous run's branch. On cairn#256 that made a new run start from an older run's partial commit, and its OPEN_PR step found the older run's closed pull request and updated that instead of opening one.

Continuing an earlier run's work stays possible, as a choice: the factory setting `runs.new.workspace: current-checkout` (default `new-worktree`) makes a new run start on the earlier run's branch, and the dashboard's New run on this branch does it for one run. Both take the branch of the run being restarted, or for a run the intake starts, the issue's latest run. A run that continues a branch also reuses that branch's open pull request.

Consequences: a branch exists per run, and nothing deletes it yet. A person's commits on an old branch do not reach a restarted run unless they choose to continue it.
