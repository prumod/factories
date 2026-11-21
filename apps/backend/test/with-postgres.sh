#!/usr/bin/env bash
# Start a throwaway Postgres on a random local port, export FACTORY_TEST_DATABASE_URL and run
# the given command (default: bun run test). Uses docker when the daemon is reachable, else the
# host's Postgres server binaries (/usr/lib/postgresql/*/bin). Removes the server on exit.
#   apps/backend/test/with-postgres.sh                      # every test, the database tests included
#   apps/backend/test/with-postgres.sh bun run test test/engine-db.test.ts  # a path below apps/backend
set -euo pipefail

[ "$#" -gt 0 ] || set -- bun run test
port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
password=factory-test
# A throwaway server: skip durability, so creating and dropping a database per test stays fast on
# slow disks (VMs), where the database tests otherwise hit vitest's timeouts.
fast=(-c fsync=off -c synchronous_commit=off -c full_page_writes=off)

if docker info >/dev/null 2>&1; then
  name="factory-test-pg-$port"
  # The data directory lives in memory: on a busy disk, initdb's flush of a new data directory alone outlasts the wait
  # below.
  docker run -d --rm --name "$name" --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD="$password" \
    -p "127.0.0.1:$port:5432" postgres:16 "${fast[@]}" >/dev/null
  trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
  url="postgres://postgres:$password@127.0.0.1:$port/postgres"
else
  bin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
  if [ -z "$bin" ] || [ ! -x "$bin/initdb" ]; then
    echo "with-postgres.sh: neither docker nor Postgres server binaries are available" >&2
    exit 1
  fi
  dir=$(mktemp -d "${TMPDIR:-/tmp}/factory-test-pg.XXXXXX")
  "$bin/initdb" -D "$dir/data" -U postgres --auth=trust >/dev/null
  # No Unix socket: TCP on 127.0.0.1 only, so the server also runs where sockets in /tmp are not allowed.
  "$bin/pg_ctl" -D "$dir/data" -l "$dir/log" -w \
    -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories='' ${fast[*]}" start >/dev/null
  trap '"$bin/pg_ctl" -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
  url="postgres://postgres@127.0.0.1:$port/postgres"
fi

# Up to 120s: a loaded machine can take over a minute to start the server.
for _ in $(seq 1 120); do
  if psql "$url" -qAtc 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
psql "$url" -qAtc 'SELECT 1' >/dev/null

FACTORY_TEST_DATABASE_URL="$url" "$@"
