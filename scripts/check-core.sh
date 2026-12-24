#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
code=(apps packages scripts docker deploy Dockerfile)
skip=(':!scripts/check-core.sh' ':!apps/*/test/*' ':!packages/*/test/*')

static='The factory (is working|needs more|stopped|will not|opened)|prumod|factory-test|claude-(opus|sonnet|haiku)-[0-9]|factory-agent:|node:[0-9]|python:[0-9]|bookworm|ubuntu:|FACTORY_TARGET_REPO|FACTORY_TRIGGER_LABEL'

literals="$(node - "${FACTORY_DEFINITIONS_DIR:-$root/.prumod-factory}" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const root = process.argv[2];
const vals = new Set();
const load = (p) => yaml.parse(fs.readFileSync(p, "utf8"));
const front = (p) => {
  const t = fs.readFileSync(p, "utf8");
  return t.startsWith("---") ? yaml.parse(t.split("---")[1]) || {} : {};
};
const files = (d, sub, name) => {
  const dir = path.join(d, sub);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith("."))
    .map((e) => (name ? path.join(dir, e.name, name) : path.join(dir, e.name)))
    .filter((p) => fs.existsSync(p));
};
// ROOT is one definition when it holds factory.yaml, else a folder of them.
const defs = fs.existsSync(path.join(root, "factory.yaml"))
  ? [root]
  : fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(root, e.name))
      .filter((d) => fs.existsSync(path.join(d, "factory.yaml")));
for (const d of defs) {
  const f = load(path.join(d, "factory.yaml"));
  vals.add(f.name);
  vals.add(f.alias);
  vals.add((f.workerDefaults || {}).model);
  vals.add(((f.workerDefaults || {}).harness || {}).model);
  vals.add((f.scorerDefaults || {}).model);
  for (const r of f.repositories || []) for (const v of [r.owner, r.name, `${r.owner}/${r.name}`]) vals.add(v);
  for (const p of files(d, "workers", "worker.md")) {
    vals.add(front(p).model);
    vals.add((front(p).harness || {}).model);
  }
  for (const p of files(d, "scorers", "scorer.md")) vals.add(front(p).model);
  for (const p of files(d, "automations", "automation.md")) {
    vals.add(front(p).model);
    vals.add((front(p).harness || {}).model);
    for (const t of front(p).triggers || []) {
      const flt = t.filter || {};
      // A filter value is a list, or (0.1) an object of lists: { in, not_in }.
      const listed = (v) => (Array.isArray(v) ? v : [...((v || {}).in || []), ...((v || {}).not_in || [])]);
      for (const v of ["repos", "assignees", "labels", "authors"].flatMap((k) => listed(flt[k]))) vals.add(v);
    }
  }
  for (const p of files(d, "runners").filter((x) => x.endsWith(".yaml"))) {
    vals.add((((load(p) || {}).platform || {}).linux || {}).dockerImage);
  }
}
// This repo's own factory is named after the core ("factory", alias "Factory"): the core's own word, not organization data.
const own = (v) => v.toLowerCase() === "factory";
console.log([...vals].filter((v) => typeof v === "string" && v.length >= 3 && !own(v)).sort().join("\n"));
JS
)"

allow='^(Dockerfile:[0-9]+:FROM [^ ]+$|deploy/docker-compose\.yml:[0-9]+: +FACTORY_DEFINITIONS_PATH: \$\{FACTORY_DEFINITIONS_PATH:-\.prumod-factory\}$)'

hits="$( { git grep --untracked -n -I -E "$static" -- "${code[@]}" "${skip[@]}" || true
          [ -z "$literals" ] || git grep --untracked -n -I -w -F -f <(printf '%s\n' "$literals") -- "${code[@]}" "${skip[@]}" || true
        } | sort -u | grep -v -E "$allow" || true)"
allowed_env='FACTORY_(DEFINITIONS_PATH|DEFINITIONS_BRANCH|DEFINITIONS_POLL_SECONDS|GITHUB_TOKEN|SLACK_WEBHOOK_URL|HOME|DATA_DIR|DEFINITIONS_DIR|DATABASE_URL|SECRETS_DIR|TOOLS_VOLUME|SUBNET|PUBLIC_URL|DASHBOARD_LOGIN|GITHUB_WEB_URL|GITHUB_API_URL|ENVIRONMENT|AGY_AUTH_FILE|CLAUDE_GATEWAY_URL|CLAUDE_GATEWAY_TOKEN|REATTACH|REVISION)'
env_reads="$( { git grep --untracked -n -I -o -E "(env\(|env\[)[[:space:]]*[\"']FACTORY_[A-Z0-9_]+|\benv\.FACTORY_[A-Z0-9_]+" -- apps packages scripts "${skip[@]}" || true
               git grep --untracked -n -I -o -E '\$\{?FACTORY_[A-Z0-9_]+' -- scripts docker Dockerfile 'deploy/*.sh' "${skip[@]}" || true
             } | grep -v -E "[\"'{\$.]${allowed_env}\$" || true)"
[ -z "$env_reads" ] || hits="$(printf '%s\n%s' "$hits" "$env_reads" | sed '/^$/d')"

if [ -n "$hits" ]; then
  echo "check-core: organization or person data in code (move it to the definition):" >&2
  printf '%s\n' "$hits" >&2
  exit 1
fi
echo "check-core: no organization or person data in code ($(printf '%s\n' "$literals" | grep -c .) definition literals checked)"
