#!/usr/bin/env bash
# Sourced by the scripts that run a pinned release binary (secret-scan.sh, lint-workflows.sh). Not run directly.
#
# pinned_tool NAME VERSION URL SHA256 prints the path of a verified binary. On Linux x86_64 it downloads the
# release archive once into ${XDG_CACHE_HOME:-$HOME/.cache}/factory-tools, checks the archive against SHA256,
# and reuses the binary after that. The archive must hold NAME at its top level.
# On other platforms it uses NAME from PATH, unverified, and warns.
pinned_tool() {
  local name="$1" version="$2" url="$3" sha256="$4"

  if [[ "$(uname -sm)" != "Linux x86_64" ]]; then
    if ! command -v "$name" >/dev/null; then
      echo "error: $name is not on PATH. Install $name $version; the pinned download covers Linux x86_64 only." >&2
      return 1
    fi
    echo "warning: $name is pinned to $version for Linux x86_64; using $(command -v "$name") without a checksum." >&2
    command -v "$name"
    return 0
  fi

  local dir="${XDG_CACHE_HOME:-$HOME/.cache}/factory-tools/$name-$version"
  local bin="$dir/$name"
  if [[ ! -x "$bin" ]]; then
    local tmp
    tmp="$(mktemp -d)"
    curl -sSfL -o "$tmp/archive.tar.gz" "$url"
    if ! echo "$sha256  $tmp/archive.tar.gz" | sha256sum -c --quiet -; then
      rm -rf "$tmp"
      echo "error: the $name $version download does not match its pinned SHA-256. Not using it." >&2
      return 1
    fi
    mkdir -p "$dir"
    tar -xzf "$tmp/archive.tar.gz" -C "$tmp" "$name"
    mv "$tmp/$name" "$bin"
    rm -rf "$tmp"
  fi
  printf '%s\n' "$bin"
}
