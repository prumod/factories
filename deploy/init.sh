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
# Signs the dashboard's session cookie (apps/backend/src/dashboard.ts).
gen dashboard-session-secret 32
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
  node - "${FACTORY_SUBNET:-10.213.47.0/24}" <<'JS'
const BLOCKED = ["0.0.0.0/8", "10.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16",
  "::1/128", "fc00::/7", "fe80::/10"];

function parseV4(s) {
  const p = s.split(".");
  if (p.length !== 4 || !p.every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) <= 255)) return null;
  return p.reduce((a, x) => (a << 8n) | BigInt(x), 0n);
}
function parseV6(s) {
  if (!/^[0-9a-fA-F:]+$/.test(s) || (s.match(/::/g) || []).length > 1) return null;
  const [head, tail] = s.includes("::") ? s.split("::") : [s, null];
  const h = head === "" ? [] : head.split(":");
  const t = tail === null || tail === "" ? [] : tail.split(":");
  const parts = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  if (parts.length !== 8 || !parts.every((x) => /^[0-9a-fA-F]{1,4}$/.test(x))) return null;
  return parts.reduce((a, x) => (a << 16n) | BigInt("0x" + x), 0n);
}
function parse(cidr) {
  const m = /^([^/]+)\/(\d{1,3})$/.exec(cidr);
  const v6 = m && m[1].includes(":");
  const addr = m && (v6 ? parseV6(m[1]) : parseV4(m[1]));
  const bits = v6 ? 128 : 32;
  const len = m ? Number(m[2]) : -1;
  if (addr === null || addr === undefined || len < 0 || len > bits) throw new Error(`invalid network: ${cidr}`);
  if (addr & ((1n << BigInt(bits - len)) - 1n)) throw new Error(`${cidr} has host bits set`);
  return { v6, bits, addr, len };
}
function fmt(n) {
  if (!n.v6) return [24n, 16n, 8n, 0n].map((sh) => String((n.addr >> sh) & 255n)).join(".") + "/" + n.len;
  const g = Array.from({ length: 8 }, (_, i) => Number((n.addr >> BigInt(112 - 16 * i)) & 0xffffn));
  let best = [-1, 0];
  for (let i = 0; i < 8; ) {
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > best[1]) best = [i, j - i];
    i = Math.max(j, i + 1);
  }
  const hex = g.map((x) => x.toString(16));
  const text = best[1] >= 2 ? hex.slice(0, best[0]).join(":") + "::" + hex.slice(best[0] + best[1]).join(":") : hex.join(":");
  return text + "/" + n.len;
}
const within = (inner, outer) => inner.v6 === outer.v6 && inner.len >= outer.len && inner.addr >> BigInt(inner.bits - outer.len) === outer.addr >> BigInt(outer.bits - outer.len);
// ipaddress.address_exclude: the networks that cover `net` except `keep` (keep is inside net).
function exclude(net, keep) {
  const out = [];
  let cur = net;
  while (cur.len < keep.len) {
    const len = cur.len + 1;
    const lo = { ...cur, len };
    const hi = { ...cur, len, addr: cur.addr | (1n << BigInt(cur.bits - len)) };
    const [inside, other] = within(keep, lo) ? [lo, hi] : [hi, lo];
    out.push(other);
    cur = inside;
  }
  return out;
}
const keep = parse(process.argv[2]);
const out = [];
for (const r of BLOCKED) {
  const n = parse(r);
  if (n.v6 === keep.v6 && within(keep, n)) out.push(...exclude(n, keep).map(fmt));
  else out.push(r);
}
console.log(out.join(","));
JS
}
blocked="$(blocked_ranges)"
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
BLOCKED_PRIVATE_IP_RANGES=$blocked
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
