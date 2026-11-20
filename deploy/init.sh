#!/usr/bin/env bash
# One-shot init for the factory compose project. Runs as root before every start.
# Generates internal secrets once (kept in the "secrets" volume) and prepares directories
# and the agent tools volume for non-root services.
set -euo pipefail
S=/secrets
umask 022
mkdir -p "$S"
gen() { [ -s "$S/$1" ] || { openssl rand -hex "${2:-24}" | tr -d '\n' >"$S/$1"; echo "generated $1"; }; }
gen postgres-password 16
gen opensandbox-api-key 24
# Signs the dashboard's session cookie (apps/backend/src/dashboard.ts).
gen dashboard-session-secret 32
chmod 644 "$S"/*
mkdir -p /data/runs
chown 1000:1000 /data /data/runs
# The agent tools bundle (docker/bundle-tools.sh), which every agent sandbox mounts
# read-only at /opt/factory-tools. Copied only when the image holds a different bundle.
if [ -d /tools ] && [ "$(cat /tools/.bundle-id 2>/dev/null)" != "$(cat /opt/factory-tools/.bundle-id)" ]; then
  find /tools -mindepth 1 -delete
  cp -a /opt/factory-tools/. /tools/
  echo "agent tools bundle $(cat /tools/.bundle-id) copied"
fi
echo "init done"
