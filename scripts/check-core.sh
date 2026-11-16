#!/usr/bin/env bash
# Fail when code holds data that belongs to one organization or person, or reads it
# from the environment. The definition (factory.yaml, agents/, automations/, runners/,
# skills/, policies/) is the only place for such data; deployment secrets are the
# only other input.
# Code: orchestrator/, adapters/, schemas/, scripts/, docker/, deploy/, Dockerfile.
# Deployment secrets and paths are the only environment variables code may read (see 3).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
code=(orchestrator adapters schemas scripts docker deploy Dockerfile)

# 1. Fixed patterns: the org, repo and alias names, Claude model IDs, toolchain images,
#    and the removed environment overrides of the target repo and the trigger label.
static='The factory (is working|needs more|stopped|will not|opened)|prumod|factory-test|claude-(opus|sonnet|haiku)-[0-9]|factory-agent:|node:[0-9]|python:[0-9]|bookworm|ubuntu:|FACTORY_TARGET_REPO|FACTORY_TRIGGER_LABEL'

# 2. Every literal the definition sets that names an organization, person or image:
#    repositories (owner, name, owner/name), alias, routing labels, assignees,
#    agent models and runner images.
literals="$(python3 -I - "${FACTORY_DEFINITION_DIR:-$root}" <<'PY'
import glob, os, sys, yaml
d = sys.argv[1]
def front(path):
    t = open(path).read()
    return yaml.safe_load(t.split("---", 2)[1]) if t.startswith("---") else {}
f = yaml.safe_load(open(os.path.join(d, "factory.yaml")))
vals = {f.get("alias"), (f.get("agentDefaults") or {}).get("model")}
for r in f.get("repositories") or []:
    vals |= {r["owner"], r["name"], f"{r['owner']}/{r['name']}"}
for p in glob.glob(os.path.join(d, "agents/*/agent.md")):
    vals.add(front(p).get("model"))
for p in glob.glob(os.path.join(d, "automations/*/automation.md")):
    for t in front(p).get("triggers") or []:
        flt = t.get("filter") or {}
        vals |= set(flt.get("repos") or []) | set(flt.get("assignees") or []) | set(flt.get("labels") or [])
for p in glob.glob(os.path.join(d, "runners/*.yaml")):
    vals.add((((yaml.safe_load(open(p)) or {}).get("platform") or {}).get("linux") or {}).get("dockerImage"))
print("\n".join(sorted(v for v in vals if isinstance(v, str) and len(v) >= 3)))
PY
)"

# Allowed exceptions, each with its reason (matched against "path:line:text"):
#   scripts/check-core.sh            holds the patterns themselves.
#   Dockerfile FROM line             the factory's own build base (Python, Node for Claude
#                                    Code and Playwright). It builds the tools bundle; agent
#                                    steps never run in it (they use runners/*.yaml dockerImage).
allow='^(Dockerfile:[0-9]+:FROM [^ ]+$)'

hits="$( { git grep -n -I -E "$static" -- "${code[@]}" ':!scripts/check-core.sh' || true
          [ -z "$literals" ] || git grep -n -I -w -F -f <(printf '%s\n' "$literals") -- "${code[@]}" ':!scripts/check-core.sh' || true
        } | sort -u | grep -v -E "$allow" || true)"
# 3. Environment reads: code may read only the deployment secrets and the deployment
#    paths. Any other FACTORY_* variable would be a way around the definition.
#   Allowed: the secrets GITHUB_TOKEN and SLACK_WEBHOOK_URL; the deployment paths HOME,
#   DATA_DIR, DEFINITION_DIR, DATABASE_URL, SECRETS_DIR and TOOLS_VOLUME; and SUBNET, the
#   compose network range deploy/init.sh keeps reachable for SuperPlane (a host setting).
allowed_env='FACTORY_(GITHUB_TOKEN|SLACK_WEBHOOK_URL|HOME|DATA_DIR|DEFINITION_DIR|DATABASE_URL|SECRETS_DIR|TOOLS_VOLUME|SUBNET)'
#   Python: os.environ.get / os.environ[...] / os.getenv / config.env with a FACTORY_* name.
#   Shell (scripts/, docker/, deploy/*.sh, Dockerfile): $FACTORY_* or ${FACTORY_*.
#   Not scanned: deploy/docker-compose.yml, which passes the secrets and paths above into
#   the containers and interpolates its own deployment settings (FACTORY_SUBNET, ports).
env_reads="$( { git grep -n -I -o -E "(environ(\.get)?\(|environ\[|getenv\(|env\()[[:space:]]*[\"']FACTORY_[A-Z0-9_]+" -- orchestrator adapters scripts ':!scripts/check-core.sh' || true
               git grep -n -I -o -E '\$\{?FACTORY_[A-Z0-9_]+' -- scripts docker Dockerfile 'deploy/*.sh' ':!scripts/check-core.sh' || true
             } | grep -v -E "[\"'{\$]${allowed_env}\$" || true)"
[ -z "$env_reads" ] || hits="$(printf '%s\n%s' "$hits" "$env_reads" | sed '/^$/d')"

if [ -n "$hits" ]; then
  echo "check-core: organization or person data in code (move it to the definition):" >&2
  printf '%s\n' "$hits" >&2
  exit 1
fi
echo "check-core: no organization or person data in code ($(printf '%s\n' "$literals" | grep -c .) definition literals checked)"
