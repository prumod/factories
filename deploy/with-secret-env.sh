#!/bin/sh
# Usage: with-secret-env.sh NAME=secret-file [NAME=secret-file ...] -- CMD [ARGS...]
# Exports each NAME with the contents of /secrets/<secret-file>, then execs CMD.
# Keeps generated secrets out of compose files and `docker inspect` output.
set -eu
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  name=${1%%=*}
  file=${1#*=}
  value=$(cat "/secrets/$file")
  export "$name=$value"
  shift
done
[ "${1:-}" = "--" ] && shift
exec "$@"
