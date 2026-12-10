#!/usr/bin/env bash
# Samples every 5 s until killed: bytes transmitted on the uplink, and the NVMe's sectors written, sectors read
# and milliseconds busy. Usage: sample.sh <uplink-interface> <output.tsv>
set -u

iface="$1"
out="$2"

printf 'epoch\ttx_bytes\tnvme_sectors_written\tnvme_sectors_read\tnvme_io_ms\n' > "$out"

while :; do
  tx=$(awk -v i="$iface" '{ gsub(":", " ") } $1 == i { print $10 }' /proc/net/dev)
  disk=$(awk '$3 == "nvme0n1" { print $10 "\t" $6 "\t" $13 }' /proc/diskstats)
  printf '%s\t%s\t%s\n' "$(date +%s)" "$tx" "$disk" >> "$out"
  sleep 5
done
