#!/bin/sh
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
