#!/usr/bin/env bash
# Start a throwaway Postgres on a random local port, export FACTORY_TEST_DATABASE_URL and run
# the given command (default: the backend tests). Uses docker when the daemon is reachable, else the
# host's Postgres server binaries (/usr/lib/postgresql/*/bin). Removes the server on exit.
#   apps/backend/test/with-postgres.sh                      # every test, the database tests included
#   apps/backend/test/with-postgres.sh bun run --cwd apps/backend test test/engine-db.test.ts  # a path below apps/backend
set -euo pipefail

fail() { echo "with-postgres.sh: $*" >&2; exit 1; }
command -v psql >/dev/null || fail "psql is not installed (install the postgresql-client package)"
[ "$#" -gt 0 ] || set -- bun run --cwd apps/backend test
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
    -p "127.0.0.1:$port:5432" postgres:16 "${fast[@]}" >/dev/null \
    || fail "docker could not start postgres:16 (image pull blocked, or no network?)"
  trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
  url="postgres://postgres:$password@127.0.0.1:$port/postgres"
else
  bin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
  if [ -z "$bin" ] || [ ! -x "$bin/initdb" ]; then
    fail "docker is not reachable (\`docker info\` fails: start the daemon, or run outside a sandbox) and no host Postgres server binaries exist in /usr/lib/postgresql"
  fi
  dir=$(mktemp -d "${TMPDIR:-/tmp}/factory-test-pg.XXXXXX")
  # Set before initdb: a failed start must not leave the directory behind.
  trap '"$bin/pg_ctl" -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
  "$bin/initdb" -D "$dir/data" -U postgres --auth=trust >/dev/null
  # No Unix socket: TCP on 127.0.0.1 only, so the server also runs where sockets in /tmp are not allowed.
  "$bin/pg_ctl" -D "$dir/data" -l "$dir/log" -w \
    -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories='' ${fast[*]}" start >/dev/null
  url="postgres://postgres@127.0.0.1:$port/postgres"
fi

# Up to 120s: a loaded machine can take over a minute to start the server.
for _ in $(seq 1 120); do
  if psql "$url" -qAtc 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
psql "$url" -qAtc 'SELECT 1' >/dev/null 2>&1 \
  || fail "Postgres did not accept connections on 127.0.0.1:$port within 120s (a sandbox cannot reach Docker-published ports: run outside it)"

FACTORY_TEST_DATABASE_URL="$url" "$@"
