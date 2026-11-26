Feature: Questions
  A Stage can pause a run in AWAIT_ANSWER to ask a person to pick from options or reply in free text, releasing the sandbox during the wait and resuming the asking Stage from a snapshot.

  Scenario: Worker asks a question with options and releases the sandbox
    Given a run is in a Stage whose Worker is running in a sandbox
    When the Worker submits a Question with choices
    Then the run enters AWAIT_ANSWER
    And the sandbox is snapshotted and deleted
    And the run's Run Thread shows the Question and its choices

  Scenario: Owner or Member answers a Question with a chosen option
    Given a run is in AWAIT_ANSWER for a Question from the "triage" Stage at stateSeq 3
    When an Owner submits one of the Question's choices with stateSeq 3
    Then the run returns to the "triage" Stage in a sandbox restored from the snapshot
    And the Worker continues its prior session with the answer
    And the snapshot is deleted once the resumed Stage finishes

  Scenario: Owner or Member answers a Question in free text
    Given a run is in AWAIT_ANSWER for a Question from the "spec" Stage at stateSeq 3
    When a Member submits a free-text answer with stateSeq 3
    Then the run returns to the "spec" Stage in a sandbox restored from the snapshot
    And the Worker continues its prior session with the free-text answer

  Scenario: Question answer that sends work back counts toward the target Stage's Rework limit
    Given a run resumed from AWAIT_ANSWER in the "spec" Stage
    And the "spec" Stage has reached its Rework limit
    When the Worker routes the work back to the "spec" Stage after the answer
    Then the run ends in ESCALATED

  Scenario: Stale stateSeq on a Question answer is refused
    Given a run is in AWAIT_ANSWER at stateSeq 4
    When an Owner submits an answer with stateSeq 3
    Then the answer is refused as stale
    And the run stays in AWAIT_ANSWER

  Scenario: Unanswered Question escalates after 7 days
    Given a run has waited in AWAIT_ANSWER for 7 days without an answer
    When the engine ticks
    Then the run ends in ESCALATED
    And the snapshot is deleted
