#!/bin/bash
# Builds libghostty-vt for one Zig target, such as aarch64-macos.13.0 or aarch64-ios, and prints the folder that
# holds its lib/ and include/. A build lives in a cache that every checkout shares, keyed by commit and target, since
# a cold one takes minutes. `vt/build.sh core` also links `comet-vt.c` into the library the core loads, in vt/lib.
# Zig comes from mise.toml, or from $ZIG.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=vt/ghostty.env
source "$here/ghostty.env"

host_target() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) echo aarch64-macos.13.0 ;;
    Darwin-x86_64) echo x86_64-macos.13.0 ;;
    Linux-x86_64) echo x86_64-linux-gnu ;;
    Linux-aarch64) echo aarch64-linux-gnu ;;
    *) echo "vt/build.sh: no Zig target for $(uname -sm)" >&2; exit 1 ;;
  esac
}

zig="${ZIG:-$( (cd "$here" && mise which zig 2>/dev/null) || command -v zig || true)}"
[ -n "$zig" ] || { echo "vt/build.sh: Zig is missing. Run 'mise install', or set ZIG." >&2; exit 1; }

library() {
  local target="$1"
  local cache="${COMET_VT_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/comet/ghostty-vt}"
  local out="$cache/${GHOSTTY_COMMIT:0:12}-$target"
  if [ ! -f "$out/lib/libghostty-vt.a" ]; then
    mkdir -p "$cache"
    local work
    work="$(mktemp -d "$cache/.work.XXXXXX")"
    # shellcheck disable=SC2064
    trap "rm -rf '$work'" EXIT
    curl -fsSL --retry 3 "$GHOSTTY_URL" -o "$work/source.tar.gz"
    echo "$GHOSTTY_SHA256  $work/source.tar.gz" | shasum -a 256 -c - > /dev/null
    mkdir "$work/source"
    tar -xzf "$work/source.tar.gz" -C "$work/source" --strip-components 1
    (cd "$work/source" && "$zig" build -Demit-lib-vt=true -Doptimize=ReleaseFast -Dsimd=true -Dtarget="$target" -Dcpu=baseline \
      -Dversion-string="$GHOSTTY_VERSION" -Dapp-runtime=none -Demit-xcframework=false -Demit-themes=false --prefix "$work/out") >&2
    # Two builds can race here. The one that loses keeps the other's, which is the same.
    mv "$work/out" "$out" 2> /dev/null || true
  fi
  echo "$out"
}

case "${1:-}" in
  core)
    built="$(library "$(host_target)")"
    case "$(uname -s)" in Darwin) name=libcomet-vt.dylib ;; *) name=libcomet-vt.so ;; esac
    mkdir -p "$here/lib"
    if [ ! "$here/lib/$name" -nt "$here/comet-vt.c" ] || [ ! "$here/lib/$name" -nt "$built/lib/libghostty-vt.a" ]; then
      "$zig" cc -shared -O2 -target "$(host_target)" -I "$built/include" "$here/comet-vt.c" "$built/lib/libghostty-vt.a" -lc++ -o "$here/lib/$name.tmp"
      mv "$here/lib/$name.tmp" "$here/lib/$name"
    fi
    echo "$here/lib/$name"
    ;;
  "") library "$(host_target)" ;;
  *) library "$1" ;;
esac
