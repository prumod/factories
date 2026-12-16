#!/usr/bin/env bash
# Staging acceptance of incidents: force a step of a prumod/factory-test run on staging to keep failing, then check
# that the run escalated, that exactly one incident issue opened for it, and (later) that the run continued.
# Read docs/agents/verification/README.md first. Run from anywhere on the staging host, with `gh` signed in as a
# person in the factory-test automation's `assignees`.
#
#   incidents.sh prepare CANARY     push branch factory-staging of prumod/factory-test: its definition files incidents
#                                   in prumod/factories and its runner setup fails while the agent tools lack CANARY
#   incidents.sh start              open, label and assign a test issue; prints its number
#   incidents.sh filed ISSUE        wait for the run of ISSUE to escalate; check its one incident issue
#   incidents.sh continued ISSUE    wait for the run of ISSUE to leave ESCALATED and its failed step to succeed
#   incidents.sh cleanup            delete branch factory-staging of prumod/factory-test
set -euo pipefail

TARGET=prumod/factory-test
INCIDENTS=prumod/factories
BRANCH=factory-staging
LABEL='factory:Prumod@staging'
ASSIGNEE=${ASSIGNEE:-TiagoJacinto}
POSTGRES=${POSTGRES:-factory-staging-postgres-1}
TIMEOUT_S=${TIMEOUT_S:-1800}
REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)

die() { echo "incidents.sh: $*" >&2; exit 1; }
sql() { docker exec "$POSTGRES" psql -U postgres -d factory -At -F '|' -c "$1"; }

# The issue number: digits only, since it goes into SQL.
issue_number() { [[ "${1:-}" =~ ^[0-9]+$ ]] || die "ISSUE must be an issue number"; echo "$1"; }

# The latest run of the test issue: id|state|state_seq|created_at (ISO).
run_of() {
  issue_number "$1" >/dev/null
  sql "SELECT id, state, state_seq, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')
       FROM runs WHERE issue_ref = '$TARGET#$1' ORDER BY created_at DESC LIMIT 1"
}

# Wait until `run_of ISSUE` prints a state that matches the extended regex.
wait_state() {
  local issue=$1 pattern=$2 deadline=$((SECONDS + TIMEOUT_S)) row
  while :; do
    row=$(run_of "$issue")
    [[ "$(cut -d'|' -f2 <<<"$row")" =~ ^($pattern)$ ]] && { echo "$row"; return; }
    ((SECONDS < deadline)) || die "run of $TARGET#$issue is '${row:-none}' after ${TIMEOUT_S}s, wanted $pattern"
    sleep 15
  done
}

prepare() {
  local canary=${1:?usage: incidents.sh prepare CANARY}
  [[ "$canary" =~ ^[a-z0-9-]+$ ]] || die "CANARY must be lower-case letters, digits and '-'"
  local dir
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' RETURN
  gh repo clone "$TARGET" "$dir" -- -q --depth 1
  cd "$dir"
  git checkout -q -b "$BRANCH"
  cat >>.prumod-factory/factory.yaml <<YAML

# Staging acceptance of incidents (docs/agents/verification/incidents.sh in $INCIDENTS).
incidents:
  repository: $INCIDENTS
  # The staging $INCIDENTS factory's incident automation starts a run on it (the core adds @staging).
  labels: ["factory:Factory"]
YAML
  # Every step's sandbox runs this before the agent: the step fails until the deployed agent tools hold the canary.
  local runner
  runner=$(ls .prumod-factory/runners/*.yaml | head -n1)
  cat >>"$runner" <<YAML
setupCommands:
  - >-
    test -e /opt/factory-tools/share/incident-canary-$canary || {
    echo "incident canary: /opt/factory-tools/share/incident-canary-$canary is missing. The agent tools bundle
    (docker/bundle-tools.sh in $INCIDENTS) must create it as an empty file." >&2; exit 1; }
YAML
  "$REPO_ROOT/scripts/validate.sh" "$dir/.prumod-factory"
  git add -A
  git -c user.name=incident-acceptance -c user.email=incident-acceptance@users.noreply.github.com \
    commit -q -m "Staging acceptance of incidents (canary $canary)"
  git push -q --force-with-lease origin "$BRANCH"
  echo "pushed $TARGET $BRANCH $(git rev-parse HEAD); staging loads it at its next definitions poll"
}

start() {
  local url
  url=$(gh issue create -R "$TARGET" --title "Incident acceptance $(date -u +%Y%m%dT%H%M%SZ)" --body \
    "Staging acceptance of incidents (docs/agents/verification/incidents.sh in $INCIDENTS). Add a file \`ACCEPTANCE.md\` that says \"ok\".")
  gh issue edit "$url" --add-label "$LABEL" >/dev/null
  gh issue edit "$url" --add-assignee "$ASSIGNEE" >/dev/null
  echo "${url##*/}"
}

filed() {
  local issue row id since deadline=$((SECONDS + TIMEOUT_S)) keys urls count
  issue=$(issue_number "${1:-}")
  row=$(wait_state "$issue" ESCALATED)
  id=$(cut -d'|' -f1 <<<"$row")
  since=$(cut -d'|' -f4 <<<"$row")
  echo "run $id escalated (state_seq $(cut -d'|' -f3 <<<"$row"))"
  sql "SELECT reason FROM run_states WHERE run_id = '$id' ORDER BY id DESC LIMIT 1" || true
  while :; do
    sql "SELECT kind, delivered_at IS NOT NULL, attempts, coalesce(last_error, '') FROM events
         WHERE run_id = '$id' AND kind = 'incident'"
    # The footer markers of the run's incidents, as the factory ends each issue it opens (`<!-- factory:KEY -->`).
    keys=$(sql "SELECT payload->>'key' FROM events WHERE run_id = '$id' AND kind = 'incident'" \
      | jq -Rnc '[inputs | select(length > 0) | "<!-- factory:\(.) -->"]')
    # Issues a Bot opened in the incidents repository whose body ends with one of those markers.
    urls=$(gh api --paginate "repos/$INCIDENTS/issues?state=all&since=$since&per_page=100" | jq -r --argjson keys "$keys" \
      '.[] | select(.pull_request == null and .user.type == "Bot")
           | select((.body // "" | rtrimstr("\n")) as $b | any($keys[]; . as $k | $b | endswith($k))) | .html_url')
    count=$(grep -c . <<<"$urls" || true)
    if ((count > 0)); then
      ((count == 1)) || die "$count incident issues for run $id: $urls"
      echo "incident issue: $urls"
      gh issue view "$urls" --json title,labels,assignees --jq '{title, labels: [.labels[].name], assignees: [.assignees[].login]}'
      return
    fi
    ((SECONDS < deadline)) || die "no incident issue for run $id after ${TIMEOUT_S}s"
    sleep 15
  done
}

continued() {
  local issue row id
  issue=$(issue_number "${1:-}")
  row=$(wait_state "$issue" '[a-z][a-z0-9_-]*|GRADE|OPEN_PR|AWAIT_GATE|AWAIT_ANSWER|DONE')
  id=$(cut -d'|' -f1 <<<"$row")
  echo "run $id left ESCALATED: now $(cut -d'|' -f2 <<<"$row")"
  sql "SELECT at, state, coalesce(reason, '') FROM run_states WHERE run_id = '$id' ORDER BY id"
  # The failed step's state must reach a succeeded step after the escalation.
  local deadline=$((SECONDS + TIMEOUT_S)) ok
  while :; do
    ok=$(sql "SELECT count(*) FROM steps s WHERE s.run_id = '$id' AND s.status = 'succeeded' AND s.started_at >
              (SELECT max(at) FROM run_states WHERE run_id = '$id' AND state = 'ESCALATED')")
    ((ok > 0)) && { echo "a step succeeded after the escalation: the run continued past the failed step"; return; }
    ((SECONDS < deadline)) || die "no step of run $id succeeded after its escalation within ${TIMEOUT_S}s"
    sleep 15
  done
}

cleanup() {
  gh api -X DELETE "repos/$TARGET/git/refs/heads/$BRANCH" && echo "deleted $TARGET $BRANCH"
}

case "${1:-}" in
  prepare) shift; prepare "$@" ;;
  start) start ;;
  filed) shift; filed "$@" ;;
  continued) shift; continued "$@" ;;
  cleanup) cleanup ;;
  *) sed -n '2,13p' "$0" >&2; exit 2 ;;
esac
