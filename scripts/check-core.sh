#!/usr/bin/env bash
# Fail when code holds data that belongs to one organization or person, or reads it
# from the environment. The definitions (.prumod-factory/: factory.yaml, workers/, stages/, automations/,
# runners/, skills/, policies/, stakes/) are the only place for such data; deployment
# secrets are the only other input.
# Code: apps/ (apps/backend: the TypeScript core and its schemas; apps/browser), packages/ (code
# shared by the apps), scripts/, docker/, deploy/, Dockerfile. A directory that does not exist yet
# simply has nothing to scan.
# Deployment secrets and paths are the only environment variables code may read (see 3).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
code=(apps packages scripts docker deploy Dockerfile)
# Not code: this script, which holds the patterns, and the apps' and packages' tests, which
# plant sample organization data to prove the core handles it.
skip=(':!scripts/check-core.sh' ':!apps/*/test/*' ':!packages/*/test/*')

# 1. Fixed patterns: the org, repo and alias names, Claude model IDs, toolchain images,
#    and the removed environment overrides of the target repo and the trigger label.
static='The factory (is working|needs more|stopped|will not|opened)|prumod|factory-test|claude-(opus|sonnet|haiku)-[0-9]|factory-agent:|node:[0-9]|python:[0-9]|bookworm|ubuntu:|FACTORY_TARGET_REPO|FACTORY_TRIGGER_LABEL'

# 2. Every literal a definition sets that names an organization, person or image:
#    repositories (owner, name, owner/name), alias, routing labels, assignees,
#    agent models and runner images.
# (Needs Node >= 22 and `bun install`: it reads the definition with the same YAML parser as the core.)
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

# Allowed exceptions, each with its reason (matched against "path:line:text"):
#   scripts/check-core.sh            holds the patterns themselves.
#   Dockerfile FROM line             the factory's own build base (Node: the core's runtime,
#                                    Claude Code and Playwright). It builds the tools bundle;
#                                    agent steps never run in it (they use runners/*.yaml dockerImage).
#   deploy/docker-compose.yml        the default folder in each registered repository, .prumod-factory, in the
#   FACTORY_DEFINITIONS_PATH line   deployment's compose file. deploy/.env overrides it; the core code holds no default.
allow='^(Dockerfile:[0-9]+:FROM [^ ]+$|deploy/docker-compose\.yml:[0-9]+: +FACTORY_DEFINITIONS_PATH: \$\{FACTORY_DEFINITIONS_PATH:-\.prumod-factory\}$)'

hits="$( { git grep --untracked -n -I -E "$static" -- "${code[@]}" "${skip[@]}" || true
          [ -z "$literals" ] || git grep --untracked -n -I -w -F -f <(printf '%s\n' "$literals") -- "${code[@]}" "${skip[@]}" || true
        } | sort -u | grep -v -E "$allow" || true)"
# 3. Environment reads: code may read only the deployment secrets and the deployment
#    paths. Any other FACTORY_* variable would be a way around the definition.
#   Allowed: the secrets GITHUB_TOKEN and SLACK_WEBHOOK_URL; the deployment paths HOME,
#   DATA_DIR, DEFINITIONS_DIR, DATABASE_URL, SECRETS_DIR and TOOLS_VOLUME; SUBNET, the
#   compose network range (a host setting); and
#   the dashboard's deployment settings (apps/backend/src/dashboard.ts): PUBLIC_URL, its public
#   address; DASHBOARD_LOGIN, the one GitHub login the operator lets sign in (who may see this
#   deployment, not what the factory does); GITHUB_WEB_URL and GITHUB_API_URL, GitHub's addresses;
#   ENVIRONMENT, the deployment's environment name (staging), which only suffixes the definition's labels;
#   AGY_AUTH_FILE, the deployment path to the mounted agy OAuth token file for VERIFY code_review;
#   CLAUDE_GATEWAY_URL and CLAUDE_GATEWAY_TOKEN, the address and key of an Anthropic-compatible proxy that
#   agent sandboxes use instead of the subscription token (apps/backend/src/sandbox-runner.ts): a deployment
#   address and a deployment secret, like GITHUB_API_URL and GITHUB_TOKEN;
#   DEFINITIONS_PATH, the folder in each registered repository that holds its factory (setting it turns
#   the registry on), and DEFINITIONS_POLL_SECONDS, how often the registry checks them
#   (apps/backend/src/cli.ts, apps/backend/src/definition-source.ts), and DEFINITIONS_BRANCH, the branch the
#   registry reads a repository's folder from where it has one, else its default branch (a deployment's
#   rollout switch; apps/backend/src/definition-source.ts);
#   REATTACH, the kill switch of re-attach after an Orchestrator restart (0: off), an operator's choice for the
#   whole deployment, not a factory's (apps/backend/src/cli.ts, docs/adr/0005-an-orchestrator-restart-keeps-the-sandbox.md);
#   REVISION, the commit the image was built from (a build argument of the deploy workflows, Dockerfile), which
#   tells whether an incident's fix is deployed (apps/backend/src/engine.ts continueFixedRuns);
#   TRANSCRIPT_DELTA, the rollout switch for incremental live transcript polling (1: on; unset/off in production
#   until staging acceptance passes; apps/backend/src/dashboard.ts).
allowed_env='FACTORY_(DEFINITIONS_PATH|DEFINITIONS_BRANCH|DEFINITIONS_POLL_SECONDS|GITHUB_TOKEN|SLACK_WEBHOOK_URL|HOME|DATA_DIR|DEFINITIONS_DIR|DATABASE_URL|SECRETS_DIR|TOOLS_VOLUME|SUBNET|PUBLIC_URL|DASHBOARD_LOGIN|GITHUB_WEB_URL|GITHUB_API_URL|ENVIRONMENT|AGY_AUTH_FILE|CLAUDE_GATEWAY_URL|CLAUDE_GATEWAY_TOKEN|REATTACH|REVISION|TRANSCRIPT_DELTA)'
#   TypeScript (apps/, packages/): process.env.FACTORY_*, process.env["FACTORY_*"], env.FACTORY_* (an env
#   object passed in) and env("FACTORY_*") (config.env).
#   Shell (scripts/, docker/, deploy/*.sh, Dockerfile): $FACTORY_* or ${FACTORY_*.
#   Not scanned: deploy/docker-compose.yml, which passes the secrets and paths above into
#   the containers and interpolates its own deployment settings (FACTORY_SUBNET, ports).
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
