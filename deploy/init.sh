#!/usr/bin/env bash
set -euo pipefail
S=/secrets
umask 022
mkdir -p "$S"
gen() { [ -s "$S/$1" ] || { openssl rand -hex "${2:-24}" | tr -d '\n' >"$S/$1"; echo "generated $1"; }; }
gen postgres-password 16
gen opensandbox-api-key 24
gen dashboard-session-secret 32
chmod 644 "$S"/*
mkdir -p /data/runs
chown 1000:1000 /data /data/runs
if [ -d /tools ] && [ "$(cat /tools/.bundle-id 2>/dev/null)" != "$(cat /opt/factory-tools/.bundle-id)" ]; then
  find /tools -mindepth 1 -delete
  cp -a /opt/factory-tools/. /tools/
  echo "agent tools bundle $(cat /tools/.bundle-id) copied"
fi
echo "init done"
