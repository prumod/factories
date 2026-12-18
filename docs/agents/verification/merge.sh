#!/usr/bin/env bash
# Read-only acceptance on the staging host. Print a small evidence record without prompts, tokens or ticket text.
set -euo pipefail
repo=prumod/factory-test-public
issue=${1:?usage: merge.sh ISSUE APP_ID}
app=${2:?numeric staging App ID required}
[[ "$app" =~ ^[1-9][0-9]*$ && "$app" != 15368 ]] || exit 2
[[ "$issue" =~ ^[1-9][0-9]*$ ]] || exit 2
row=$(docker exec factory-staging-postgres-1 psql -X -U postgres -d factory -At -v ON_ERROR_STOP=1 -c "
  SELECT json_build_object('run',id,'state',state,'head',head_sha,'verdict',verdict->>'verdict',
    'verified',verdict->>'commit_sha','tamper',verdict->>'tamper_check','pr',pr->'number',
    'merge',pr->>'merge_commit_sha','base',pr->'risk'->>'base','method',pr->'risk'->>'method',
    'risk',pr->'risk'->>'overall','decision',pr->'risk'->>'merger','assessed',pr->'risk'->>'head',
    'lines',pr->'risk'->'lines','ci',pr->>'ci')
  FROM runs WHERE issue_ref='$repo#$issue' ORDER BY created_at DESC LIMIT 1")
jq -e '.state=="DONE" and .verdict=="pass" and .tamper=="clean" and .ci=="success" and
 .head==.verified and .head==.assessed and .risk=="low" and .decision=="agent" and .method=="merge-risk" and
 .lines==10 and (.pr|type=="number") and ([.head,.base,.merge]|all(test("^[a-f0-9]{40}$")))' <<<"$row" >/dev/null
number=$(jq -r .pr <<<"$row")
head=$(jq -r .head <<<"$row")
merge=$(jq -r .merge <<<"$row")
base=$(jq -r .base <<<"$row")
gh api "repos/$repo/issues/$issue" | jq -e '.state=="closed" and .state_reason=="completed"' >/dev/null
pull=$(gh api "repos/$repo/pulls/$number")
jq -e --arg head "$head" --arg merge "$merge" '.merged and .head.sha==$head and .base.ref=="main" and
 .merge_commit_sha==$merge and .merged_by.type=="Bot"' <<<"$pull" >/dev/null
gh api "repos/$repo/commits/$merge" | jq -e --arg base "$base" '.parents[0].sha==$base' >/dev/null
gh api --paginate "repos/$repo/issues/$number/timeline" | jq -se '[.[][]|select(.event=="merged")]|length==1' >/dev/null
gh api --paginate "repos/$repo/pulls/$number/reviews" | jq -se '[.[][]|select(.state=="APPROVED")]|length==0' >/dev/null
checks=$(gh api "repos/$repo/commits/$head/check-runs?per_page=100" | jq -ce --arg head "$head" '
  select(.total_count==(.check_runs|length)) | [.check_runs[]|select(.head_sha==$head)|{name,status,conclusion,app:.app.id,slug:.app.slug}]')
jq -e --argjson app "$app" --arg actor "$(jq -r .merged_by.login <<<"$pull")" '
  def green: .status=="completed" and .conclusion=="success";
  ["test","workflow-audit","gitleaks","codeql-javascript-typescript","codeql-actions"] as $required |
  [.[]|select(.app==15368 and (.name as $name | $required | index($name)!=null))] as $ci |
  [.[]|select(.app==$app and (.slug+"[bot]")==$actor and (.name|startswith("factory/")))] as $factory |
  ($ci|all(green)) and ($factory|all(green)) and
  ($required - ($ci|map(.name)) == []) and
  (["factory/verdict","factory/tamper","factory/risk"] - ($factory|map(.name)) == [])' <<<"$checks" >/dev/null
jq --argjson checks "$checks" --arg actor "$(jq -r .merged_by.login <<<"$pull")" '.+{checks:$checks,actor:$actor}' <<<"$row"
