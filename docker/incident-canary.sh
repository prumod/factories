#!/usr/bin/env bash
# Create the incident canary of the agent tools bundle: an empty file share/incident-canary-CANARY under TARGET.
# The staging acceptance of incidents waits for it (docs/agents/verification/incidents.sh). The staging image sets
# the CANARY through the INCIDENT_CANARY build argument; production leaves it empty, which creates nothing.
# Run by docker/bundle-tools.sh before the bundle's hash is taken, so the canary is part of the bundle's identity.
# Usage: incident-canary.sh TARGET_DIR [CANARY]
set -euo pipefail
T="${1:?usage: incident-canary.sh TARGET_DIR [CANARY]}"
canary="${2:-}"
[ -n "$canary" ] || exit 0
[[ "$canary" =~ ^[a-z0-9-]+$ ]] || { echo "incident-canary.sh: CANARY must be lower-case letters, digits and '-'" >&2; exit 2; }
mkdir -p "$T/share"
: >"$T/share/incident-canary-$canary"
