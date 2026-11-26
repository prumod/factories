Feature: Approval requests
  A Stage can pause a run in AWAIT_APPROVAL for a person to approve or decline a content, tool use, or stage move request, releasing the sandbox during the wait and resuming from a snapshot.

  Scenario: Worker submits an approval request and releases the sandbox
    Given a run is in a Stage whose Worker is running in a sandbox
    When the Worker submits a "content" approval request with text to review
    Then the run enters AWAIT_APPROVAL
    And the sandbox is snapshotted and deleted
    And the run's Run Thread shows the pending approval request

  Scenario: Owner or Member approves a request and follows the per-kind blueprint route
    Given a run is in AWAIT_APPROVAL for a "content" approval request at stateSeq 4
    And the blueprint routes an approved "content" request to the "implement" Stage
    When an Owner approves the request with stateSeq 4
    Then the run resumes from the snapshot in a new sandbox with the Worker's prior session
    And the run moves to the "implement" Stage
    And the snapshot is deleted once the resumed Stage finishes

  Scenario: Owner or Member declines a request and sends work back to the same Stage
    Given a run is in AWAIT_APPROVAL for a "stage move" approval request from the "spec" Stage at stateSeq 4
    And the "spec" Stage has remaining Rework limit
    When a Member declines the request with stateSeq 4 and a note
    Then the run returns to the "spec" Stage with the note
    And the Stage's rework count increases by 1

  Scenario: Declining at the Stage's Rework limit escalates the run
    Given a run is in AWAIT_APPROVAL for a "content" approval request from the "spec" Stage at stateSeq 6
    And the "spec" Stage has reached its Rework limit
    When an Owner declines the request with stateSeq 6 and a note
    Then the run ends in ESCALATED
    And the snapshot is deleted

  Scenario: Stale stateSeq on an approval decision is refused
    Given a run is in AWAIT_APPROVAL at stateSeq 5
    When an Owner approves the request with stateSeq 4
    Then the decision is refused as stale
    And the run stays in AWAIT_APPROVAL

  Scenario: Unanswered approval request escalates after 7 days
    Given a run has waited in AWAIT_APPROVAL for 7 days without an answer
    When the engine ticks
    Then the run ends in ESCALATED
    And the snapshot is deleted
