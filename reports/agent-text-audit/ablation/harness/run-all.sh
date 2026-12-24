#!/usr/bin/env bash
# Runs the 3 waves; a trial killed by a 429 is voided and rerun after a cooldown (max 6 tries per slot).
set -u
cd /tmp/abl
slot() {
  local c=$1 r=$2 n=0
  until ./run-trial.sh "$c" "$r"; do
    n=$((n+1)); [ $n -ge 6 ] && { echo "slot $c$r gave up"; return 1; }
    sleep 900
  done
}
for r in ${WAVES:-1 2 3}; do
  slot A $r & slot B $r & slot C $r & wait
  echo "wave $r finished $(date -Is)"
done
