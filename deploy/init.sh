#!/usr/bin/env bash
# One-shot init for the factory compose project. Runs as root before every start.
# Generates internal secrets once (kept in the "secrets" volume), writes
# SuperPlane's environment file, and prepares directories for non-root services.
set -euo pipefail
S=/secrets
umask 022
mkdir -p "$S"
gen() { [ -s "$S/$1" ] || { openssl rand -hex "${2:-24}" | tr -d '\n' >"$S/$1"; echo "generated $1"; }; }
gen postgres-password 16
gen rabbitmq-password 16
gen superplane-jwt 32
gen superplane-blob-signing 32
gen superplane-fleet-token 32
gen superplane-owner-password 24
gen opensandbox-api-key 24
gen factory-step-token 24
[ -s "$S/superplane-master-key" ] || { openssl rand -base64 32 | tr -d '\n' >"$S/superplane-master-key"; echo "generated superplane-master-key"; }
mkdir -p /oidc
if ! ls /oidc/*.pem >/dev/null 2>&1; then
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "/oidc/$(date -u +%s).pem" 2>/dev/null
  echo "generated OIDC signing key"
fi
chmod 755 /oidc && chmod 644 /oidc/*.pem

r() { cat "$S/$1"; }
# SuperPlane's default blocked private ranges, minus the compose subnet.
blocked_ranges() {
  python3 -I - "${FACTORY_SUBNET:-10.213.47.0/24}" <<'PY'
import ipaddress, sys
keep = ipaddress.ip_network(sys.argv[1])
out = []
for r in ["0.0.0.0/8", "10.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16",
          "::1/128", "fc00::/7", "fe80::/10"]:
    n = ipaddress.ip_network(r)
    out += [str(x) for x in n.address_exclude(keep)] if n.version == keep.version and keep.subnet_of(n) else [r]
print(",".join(out))
PY
}
cat >"$S/superplane.env" <<ENV
APP_ENV=production
APPLICATION_NAME=superplane
BASE_URL=http://localhost:${SUPERPLANE_PORT:-8000}
WEBHOOKS_BASE_URL=http://localhost:${SUPERPLANE_PORT:-8000}
SUPERPLANE_DOMAIN=localhost
PUBLIC_API_BASE_PATH=/api/v1
WEB_BASE_PATH=
REDIRECT_HTTP_REQUESTS=no
DB_HOST=postgres
DB_PORT=5432
DB_NAME=superplane
DB_USERNAME=postgres
DB_PASSWORD=$(r postgres-password)
POSTGRES_DB_SSL=false
RABBITMQ_URL=amqp://superplane:$(r rabbitmq-password)@rabbitmq:5672
BLOB_STORAGE_PROVIDER=filesystem
BLOB_STORAGE_LOCAL_PATH=/var/lib/superplane/blobs
BLOB_STORAGE_SIGNING_KEY=$(r superplane-blob-signing)
SWAGGER_BASE_PATH=/app/api/swagger
RBAC_MODEL_PATH=/app/rbac/rbac_model.conf
RBAC_ORG_POLICY_PATH=/app/rbac/rbac_org_policy.csv
TEMPLATE_DIR=/app/templates
ENCRYPTION_MASTER_KEYS=env://host-v1:$(r superplane-master-key)
JWT_SECRET=$(r superplane-jwt)
OIDC_KEYS_PATH=/var/lib/superplane/oidc
FLEET_MANAGER_API_TOKEN=$(r superplane-fleet-token)
OWNER_SETUP_ENABLED=yes
BLOCK_SIGNUP=yes
ENABLE_PASSWORD_LOGIN=yes
START_PUBLIC_API=yes
START_WEB_SERVER=yes
START_EVENT_DISTRIBUTER=yes
START_CONSUMERS=yes
START_EVENT_ROUTER=yes
START_RUN_FINALIZER=yes
START_RUN_INITIALIZER=yes
START_NODE_EXECUTOR=yes
START_EXECUTION_TERMINATOR=yes
START_NODE_QUEUE_WORKER=yes
START_NODE_REQUEST_WORKER=yes
START_APP_MESSAGE_WORKER=yes
START_INTEGRATION_REQUEST_WORKER=yes
START_WEBHOOK_PROVISIONER=yes
START_WEBHOOK_CLEANUP_WORKER=yes
START_INTEGRATION_CLEANUP_WORKER=yes
START_CANVAS_CLEANUP_WORKER=yes
START_NODE_REQUEST_CLEANUP_WORKER=yes
START_ORGANIZATION_CLEANUP_WORKER=yes
START_FACTORY_CLEANUP_WORKER=yes
START_FILE_CLEANUP_WORKER=yes
START_EVENT_RETENTION_WORKER=yes
START_RUNNER_API=no
SENTRY_DSN=
SUPERPLANE_BEACON_ENABLED=no
SUPERPLANE_INSTALLATION_TYPE=single-host
SUPERPLANE_BILLING_ENABLED=no
OTEL_ENABLED=no
# The factory app's http steps call the factory service on the compose network
# (FACTORY_SUBNET). Block every other private range, as SuperPlane does by default.
BLOCKED_PRIVATE_IP_RANGES=$(blocked_ranges)
ENV
chmod 644 "$S"/*
mkdir -p /blobs /logs /data/runs
chown -R 65534:65534 /blobs /logs
chown 1000:1000 /data /data/runs
# The agent tools bundle (docker/bundle-tools.sh), which every agent sandbox mounts
# read-only at /opt/factory-tools. Copied only when the image holds a different bundle.
if [ -d /tools ] && [ "$(cat /tools/.bundle-id 2>/dev/null)" != "$(cat /opt/factory-tools/.bundle-id)" ]; then
  find /tools -mindepth 1 -delete
  cp -a /opt/factory-tools/. /tools/
  echo "agent tools bundle $(cat /tools/.bundle-id) copied"
fi
echo "init done"
