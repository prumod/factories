#!/bin/sh
# Starts the OpenSandbox server with sandbox ports (execd's unauthenticated command API among
# them) published only on the Docker host gateway, not on every host interface. Docker needs an
# IPv4 literal there, so this resolves host.docker.internal (compose: host-gateway) at start and
# fills it into the config's @HOST_GATEWAY_IPV4@ placeholder.
set -eu
gw=$(getent ahostsv4 host.docker.internal | awk 'NR==1{print $1}')
[ -n "$gw" ] || { echo "opensandbox-start.sh: cannot resolve host.docker.internal" >&2; exit 1; }
sed "s/@HOST_GATEWAY_IPV4@/$gw/" /etc/opensandbox/config.toml >/tmp/opensandbox.toml
echo "opensandbox-start.sh: publishing sandbox ports on $gw"
exec opensandbox-server --config /tmp/opensandbox.toml
