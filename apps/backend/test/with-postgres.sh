#!/usr/bin/env bash
# Start a throwaway Postgres on a random local port, export FACTORY_TEST_DATABASE_URL and run
# the given command (default: the backend tests). Uses docker when the daemon is reachable, else the
# host's Postgres server binaries (factory-test-initdb on PATH or /usr/lib/postgresql/*/bin). Removes the server on exit.
#   apps/backend/test/with-postgres.sh                      # every test, the database tests included
#   apps/backend/test/with-postgres.sh bun run --cwd apps/backend test test/engine-db.test.ts  # a path below apps/backend
set -euo pipefail

fail() { echo "with-postgres.sh: $*" >&2; exit 1; }
# Direct backend tests reuse the parent database. A runner that supplies factory-test-initdb
# also supports targeted tests without the root script, even in a fresh shell.
initdb=$(command -v factory-test-initdb || true)
if [ "${1:-}" = --backend ]; then
  shift
  if [ -n "${FACTORY_TEST_DATABASE_URL:-}" ] || [ -z "$initdb" ]; then exec "$@"; fi
fi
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
  if [ -n "$initdb" ]; then
    bin=$(dirname "$(readlink -f "$initdb")")
  else
    bin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
  fi
  if [ -z "$bin" ] || [ ! -x "$bin/initdb" ]; then
    fail "docker is not reachable (\`docker info\` fails: start the daemon, or run outside a sandbox) and no Postgres server binaries found on PATH or in /usr/lib/postgresql"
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

# The runner ships server binaries only. Probe with the same client as the tests.
ready() {
  (cd "$(dirname "${BASH_SOURCE[0]}")/.." && node -e '
    const client = new (require("pg").Client)({ connectionString: process.argv[1], connectionTimeoutMillis: 1000 });
    client.connect().then(() => client.query("SELECT 1")).catch(() => { process.exitCode = 1; }).finally(() => client.end());
  ' "$url") >/dev/null 2>&1
}

# Up to 120s: a loaded machine can take over a minute to start the server.
for _ in $(seq 1 120); do
  if ready; then break; fi
  sleep 1
done
ready \
  || fail "Postgres did not accept connections on 127.0.0.1:$port within 120s (a sandbox cannot reach Docker-published ports: run outside it)"

FACTORY_TEST_DATABASE_URL="$url" "$@"
