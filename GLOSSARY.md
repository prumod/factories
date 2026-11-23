# Factory

An automated software factory: agents take issues on a target repository and deliver pull requests.

## Language

**Agent provider**:
The tool that runs an agent for a step, such as Claude or `agy`. Each one writes its Transcript in its own line format.
_Avoid_: Provider (alone), runner, backend

**Transcript**:
The record an Agent provider keeps of one step run, stored as one file of lines. A resumed step appends each session's output to the same file.
_Avoid_: Log, session file

**Rule**:
A pattern to follow or a constraint to respect in agent work. A rule says nothing about how long it applies.
_Avoid_: Imposition, enforcement

**Stake**:
A rule that is enforced for a while and thrown out once it is no longer needed.
_Avoid_: Rule (for the temporary case), imposition, enforcement

**Attachment**:
One stake attached to one run, either enforced or unaided.

**Enforced attachment**:
An attachment whose rule is in the run's agent context. It is how the codebase memorizes the rule.
_Avoid_: Enforced run

**Unaided attachment**:
An attachment whose rule is not in the run's agent context, and whose output is checked against the rule. It is an active recall.
_Avoid_: Unaided run

**Queue**:
The stakes that are due, waiting for the next run in their scope. That run takes all of them.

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
The service that holds the code. GitHub is the first one.
_Avoid_: Git provider, forge

**Code host connection**:
One GitHub account that has allowed the factory's App to see its repositories, stored in the database. Each connection has its own GitHub token.
_Avoid_: Installation (for the stored record), integration

**Factory repo**:
A registered repository whose default branch holds `.prumod-factory/factory.yaml`.
_Avoid_: Definitions repo (for a registered repository)

**Registration**:
The owner's act of adding a repository to the factory, and the stored record of it. It writes nothing to the repository.
_Avoid_: Onboarding, import

**Owner**:
The one signed-in person the deployment's allowed login names. Only the owner administers the factory.
_Avoid_: Admin, operator (for this role)
