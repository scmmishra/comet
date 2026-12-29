#!/bin/bash
# Builds libghostty-vt for a Zig target into a shared checkout cache; `core` also links comet-vt.c into vt/lib;
# `key` and `core-key` print the host cache keys for CI.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=vt/ghostty.env
source "$here/ghostty.env"
cache="${COMET_VT_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/comet/ghostty-vt}"

host_target() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) echo aarch64-macos.13.0 ;;
    Darwin-x86_64) echo x86_64-macos.13.0 ;;
    Linux-x86_64) echo x86_64-linux-gnu ;;
    Linux-aarch64) echo aarch64-linux-gnu ;;
    *) echo "vt/build.sh: no Zig target for $(uname -sm)" >&2; exit 1 ;;
  esac
}

pinned_zig() { sed -n 's/^zig = "\(.*\)"$/\1/p' "$here/../mise.toml" 2>/dev/null | head -1; }

# On a cache hit CI skips installing Zig, so resolve the version from mise.toml before requiring the binary.
zig="${ZIG:-$( (cd "$here" && mise which zig 2>/dev/null) || true)}"
if [ -n "$zig" ]; then
  zig_version="$("$zig" version)"
else
  zig_version="$(pinned_zig)"
  if [ -z "$zig_version" ] && zig="$(command -v zig 2>/dev/null || true)" && [ -n "$zig" ]; then
    zig_version="$("$zig" version)"
  fi
fi

require_zig() {
  if [ -z "$zig" ]; then
    zig="$(command -v zig 2>/dev/null || true)"
    [ -n "$zig" ] || { echo "vt/build.sh: Zig is missing. Run 'mise install', or set ZIG." >&2; exit 1; }
    zig_version="$("$zig" version)"
  fi
}

flags() { echo -Demit-lib-vt=true -Doptimize=ReleaseFast -Dsimd=true -Dtarget="$1" -Dcpu=baseline -Dversion-string="$GHOSTTY_VERSION" -Dapp-runtime=none -Demit-xcframework=false -Demit-themes=false; }
digest() { shasum -a 256 | cut -c1-12; }
key() { echo "${GHOSTTY_COMMIT:0:12}-$1-$(printf '%s\n' "$GHOSTTY_SHA256" "$zig_version" "$(flags "$1")" | digest)"; }

core_spec() {
  case "$(uname -s)" in
    Darwin) name=libcomet-vt.dylib; named=(-Wl,-install_name,"@rpath/$name") ;;
    *) name=libcomet-vt.so; named=(-Wl,-soname,"$name") ;;
  esac
}

# Path-independent so a cached vt/lib validates across runners without Zig installed.
core_key() {
  local target="$1" name; local -a named
  core_spec
  printf '%s\n' "$(key "$target")" -shared -O2 -target "$target" "${named[@]}" -DCOMET_SNAPSHOT_FORMAT="\"${GHOSTTY_COMMIT:0:12}\"" -lc++ | cat - "$here/comet-vt.c" | digest
}

library() {
  built="$cache/$(key "$1")"
  [ -f "$built/.built" ] && return
  require_zig
  built="$cache/$(key "$1")"
  [ -f "$built/.built" ] && return
  mkdir -p "$cache"
  local work; work="$(mktemp -d "$cache/.work.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$work'" EXIT
  curl -fsSL --retry 3 "$GHOSTTY_URL" -o "$work/source.tar.gz"
  echo "$GHOSTTY_SHA256  $work/source.tar.gz" | shasum -a 256 -c - > /dev/null || { echo "vt/build.sh: checksum mismatch" >&2; exit 1; }
  mkdir "$work/source" && tar -xzf "$work/source.tar.gz" -C "$work/source" --strip-components 1
  # shellcheck disable=SC2046
  (cd "$work/source" && "$zig" build $(flags "$1") --prefix "$work/out") >&2
  touch "$work/out/.built"
  mv "$work/out" "$built" 2> /dev/null || [ -f "$built/.built" ]
}

case "${1:-}" in
  core)
    target="$(host_target)"; library "$target"
    core_spec
    linked="$(core_key "$target")"
    mkdir -p "$here/lib"
    if [ ! -f "$here/lib/$name" ] || [ "$(cat "$here/lib/.linked" 2> /dev/null)" != "$linked" ]; then
      require_zig
      linked="$(core_key "$target")"
      "$zig" cc -shared -O2 -target "$target" "${named[@]}" -DCOMET_SNAPSHOT_FORMAT="\"${GHOSTTY_COMMIT:0:12}\"" -I "$built/include" "$here/comet-vt.c" "$built/lib/libghostty-vt.a" -lc++ -o "$here/lib/$name.tmp"
      mv "$here/lib/$name.tmp" "$here/lib/$name"
      echo "$linked" > "$here/lib/.linked"
    fi
    echo "$here/lib/$name" ;;
  key) key "$(host_target)" ;;
  core-key) core_key "$(host_target)" ;;
  *) library "${1:-$(host_target)}"; echo "$built" ;;
esac
