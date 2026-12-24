#!/usr/bin/env bash
set -euo pipefail
T="${1:?usage: bundle-tools.sh /opt/factory-tools}"
[ "$T" = /opt/factory-tools ] || { echo "bundle-tools.sh: target must be /opt/factory-tools" >&2; exit 2; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rm -rf "$T"
mkdir -p "$T/bin" "$T/libexec" "$T/lib/node_modules" "$T/etc/ssl" "$T/etc/fonts" "$T/share"

cp -L "$(readlink -f "$(command -v claude)")" "$T/libexec/claude"
OCR_BIN="$(find /usr/local/lib/node_modules/@alibaba-group -path '*/bin/opencodereview' -type f 2>/dev/null | head -n1 || true)"
if [ -z "$OCR_BIN" ]; then
  OCR_BIN="$(command -v ocr || command -v opencodereview)"
fi
cp -L "$(readlink -f "$OCR_BIN")" "$T/libexec/ocr"
AGY_BIN="$(command -v agy || echo "$HOME/.local/bin/agy")"
cp -L "$(readlink -f "$AGY_BIN")" "$T/libexec/agy"
cp -L "$(command -v node)" "$T/libexec/node"
cp -a /usr/local/lib/node_modules/playwright "$T/lib/node_modules/"
[ ! -d /usr/local/lib/node_modules/playwright-core ] || cp -a /usr/local/lib/node_modules/playwright-core "$T/lib/node_modules/"
cp -a "$PLAYWRIGHT_BROWSERS_PATH" "$T/ms-playwright"
cp "$here/factory-screenshot.cjs" "$T/lib/factory-screenshot.cjs"

cp -a /usr/lib/git-core "$T/libexec/git-core"
mkdir -p "$T/share/git-core" && cp -a /usr/share/git-core/templates "$T/share/git-core/"
cp -L "$(command -v curl)" "$T/libexec/curl"

cp /etc/ssl/certs/ca-certificates.crt "$T/etc/ssl/ca-certificates.crt"
cp -a /usr/share/fonts "$T/share/fonts"
cat >"$T/etc/fonts/fonts.conf" <<'XML'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/opt/factory-tools/share/fonts</dir>
  <cachedir prefix="xdg">fontconfig</cachedir>
</fontconfig>
XML

glibc='/(libc|libm|libdl|libpthread|librt|libutil|libresolv|libnsl|libanl|ld-linux[^/]*)\.so'
find "$T/libexec" "$T/ms-playwright" "$T/lib/node_modules" -type f -print0 \
  | { xargs -0 -n 50 ldd 2>/dev/null || true; } | awk '/=> \//{print $3}' | sort -u | grep -Ev "$glibc" \
  | while read -r lib; do [ -e "$T/lib/${lib##*/}" ] || cp -L "$lib" "$T/lib/"; done
for d in /usr/lib/*-linux-gnu/nss; do [ -d "$d" ] && cp -Ln "$d"/*.so "$T/lib/" 2>/dev/null || true; done

for bin in claude ocr agy; do
  if ldd "$T/libexec/$bin" 2>/dev/null | awk '/=> \//{print $3}' | grep -Evq "$glibc"; then
    echo "bundle-tools.sh: $bin needs libraries beyond glibc:" >&2; ldd "$T/libexec/$bin" >&2; exit 1
  fi
done

wrap() {  # wrap NAME 'ENV=... ' TARGET [ARGS...]
  local name="$1" envs="$2"; shift 2
  printf '#!/bin/sh\n# Agent tools bundle wrapper (docker/bundle-tools.sh).\nT=/opt/factory-tools\n%sexec %s "$@"\n' "$envs" "$*" >"$T/bin/$name"
  chmod 755 "$T/bin/$name"
}
L='LD_LIBRARY_PATH="$T/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" '
wrap factory-node "$L" '"$T/libexec/node"'
wrap claude '' '"$T/libexec/claude"'
wrap ocr 'SSL_CERT_FILE="$T/etc/ssl/ca-certificates.crt" ' '"$T/libexec/ocr"'
wrap agy 'SSL_CERT_FILE="$T/etc/ssl/ca-certificates.crt" ' '"$T/libexec/agy"'
wrap git "export ${L}GIT_EXEC_PATH=\"\$T/libexec/git-core\" GIT_TEMPLATE_DIR=\"\$T/share/git-core/templates\" GIT_SSL_CAINFO=\"\$T/etc/ssl/ca-certificates.crt\"
" '"$T/libexec/git-core/git"'
wrap curl "${L}CURL_CA_BUNDLE=\"\$T/etc/ssl/ca-certificates.crt\" " '"$T/libexec/curl"'
wrap factory-screenshot "export ${L}PLAYWRIGHT_BROWSERS_PATH=\"\$T/ms-playwright\" NODE_PATH=\"\$T/lib/node_modules\" FONTCONFIG_FILE=\"\$T/etc/fonts/fonts.conf\" XDG_CACHE_HOME=\"\${XDG_CACHE_HOME:-/tmp/.cache}\"
" '"$T/libexec/node"' '"$T/lib/factory-screenshot.cjs"'

chmod -R a+rX "$T"
find "$T" -type f -printf '%P %s\n' | sort | sha256sum | cut -c1-16 >"$T/.bundle-id"
echo "agent tools bundle $(cat "$T/.bundle-id"): $(du -sh "$T" | cut -f1)"
