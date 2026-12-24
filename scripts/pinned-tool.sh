#!/usr/bin/env bash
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
    if ! {
      curl -sSfL -o "$tmp/archive.tar.gz" "$url" &&
        echo "$sha256  $tmp/archive.tar.gz" | sha256sum -c --quiet - &&
        mkdir -p "$dir" &&
        tar -xzf "$tmp/archive.tar.gz" -C "$tmp" "$name" &&
        mv "$tmp/$name" "$bin"
    }; then
      rm -rf "$tmp"
      echo "error: the $name $version download failed or does not match its pinned SHA-256. Not using it." >&2
      return 1
    fi
    rm -rf "$tmp"
  fi
  printf '%s\n' "$bin"
}
