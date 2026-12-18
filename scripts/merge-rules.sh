#!/usr/bin/env bash
set -euo pipefail
# Print by default. --apply requires an authorized repository administrator.
cd "$(dirname "$0")/.."
mode=${1:-}
directory=${2:-}
app=${3:-}
if [[ "$mode" != --print && "$mode" != --apply || ! -f "$directory/factory.yaml" || ! "$app" =~ ^[1-9][0-9]*$ ]]; then
  echo 'usage: scripts/merge-rules.sh --print|--apply DEFINITION_DIRECTORY FACTORY_APP_ID' >&2
  exit 2
fi
plan=$(node --input-type=module - "$directory" "$app" <<'JS'
import {readFileSync} from "node:fs";
import {parse} from "yaml";
const definition=parse(readFileSync(process.argv[2]+"/factory.yaml","utf8"));
const template=JSON.parse(readFileSync("apps/backend/defaults/policies/github-rulesets.json","utf8"));
if(definition.repositories?.length !== 1) throw Error("Use one target per definition to match the delivery engine");
const checks=definition.merge?.review?.checks;
if(!checks?.length || !Array.isArray(checks)) throw Error("Declare merge.review.checks first");
const parameters=template.rules.find(rule=>rule.type==="required_status_checks").parameters;
parameters.required_status_checks=[
 ...parameters.required_status_checks.map(check=>({...check,integration_id:Number(process.argv[3])})),
 ...checks.map(context=>({context,integration_id:15368})),
];
console.log(JSON.stringify(definition.repositories.map(({owner,name})=>({
 repo:owner+"/"+name, branch:definition.base_branch??"main",ruleset:template
}))));
JS
)
if [[ "$mode" == --print ]]; then jq . <<<"$plan"; exit; fi
while IFS= read -r entry; do
  repo=$(jq -r .repo <<<"$entry")
  branch=$(jq -r .branch <<<"$entry")
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 2
  [[ "$(gh api "repos/$repo" --jq .default_branch)" == "$branch" ]] || { echo "Wrong default branch for $repo" >&2; exit 1; }
  existing=$(gh api --paginate "repos/$repo/rulesets?includes_parents=false" --jq '.[] | select(.name=="Factory delivery") | .id')
  endpoint="repos/$repo/rulesets"
  method=POST
  if [[ -n "$existing" ]]; then
    [[ "$existing" =~ ^[0-9]+$ ]] || exit 1
    endpoint="$endpoint/$existing"
    method=PUT
  fi
  jq .ruleset <<<"$entry" | gh api --method "$method" "$endpoint" --input - --jq '[.id,.name,.enforcement]'
done < <(jq -c '.[]' <<<"$plan")
