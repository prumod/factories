#!/usr/bin/env bash
set -u
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
i=0
for cmd in "$@"; do
  i=$((i + 1))
  ( start=$SECONDS; bash -c "$cmd" >"$dir/$i.out" 2>&1; echo "$?" >"$dir/$i.rc"; echo "$((SECONDS - start))" >"$dir/$i.sec" ) &
done
status=0
for n in $(seq 1 "$i"); do
  while [ ! -f "$dir/$n.sec" ]; do sleep 0.2; done
  rc=$(cat "$dir/$n.rc")
  [ "$rc" = 0 ] || status=1
  cmd=${!n}
  echo "===== $cmd: $([ "$rc" = 0 ] && echo ok || echo "FAILED ($rc)") in $(cat "$dir/$n.sec")s ====="
  cat "$dir/$n.out"
done
exit "$status"
