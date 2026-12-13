#!/bin/bash
# Builds libghostty-vt for one Zig target, such as aarch64-macos.13.0 or aarch64-ios, and prints the folder that
# holds its lib/ and include/. A build lives in a cache that every checkout shares, since a cold one takes about a
# minute. Its folder is named by a key of everything the build depends on, and a build counts only once its stamp is
# there. `vt/build.sh core` also links `comet-vt.c` into the library the core loads, in vt/lib.
# `vt/build.sh key` prints the key of the host's build, for CI's cache. Zig comes from mise.toml, or from $ZIG.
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

zig="${ZIG:-$( (cd "$here" && mise which zig 2>/dev/null) || command -v zig || true)}"
[ -n "$zig" ] || { echo "vt/build.sh: Zig is missing. Run 'mise install', or set ZIG." >&2; exit 1; }
zig_version="$("$zig" version)"

flags() {
  echo -Demit-lib-vt=true -Doptimize=ReleaseFast -Dsimd=true -Dtarget="$1" -Dcpu=baseline -Dversion-string="$GHOSTTY_VERSION" \
    -Dapp-runtime=none -Demit-xcframework=false -Demit-themes=false
}

digest() { shasum -a 256 | cut -c1-12; }

key() { echo "${GHOSTTY_COMMIT:0:12}-$1-$(printf '%s\n' "$GHOSTTY_SHA256" "$zig_version" "$(flags "$1")" | digest)"; }

# Sets `built` to the folder of the target's build. It runs in this shell, not in $(...), where Bash drops `set -e`.
library() {
  local target="$1"
  built="$cache/$(key "$target")"
  [ -f "$built/.built" ] && return
  mkdir -p "$cache"
  local work
  work="$(mktemp -d "$cache/.work.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$work'" EXIT
  curl -fsSL --retry 3 "$GHOSTTY_URL" -o "$work/source.tar.gz"
  echo "$GHOSTTY_SHA256  $work/source.tar.gz" | shasum -a 256 -c - > /dev/null
  mkdir "$work/source"
  tar -xzf "$work/source.tar.gz" -C "$work/source" --strip-components 1
  # shellcheck disable=SC2046
  (cd "$work/source" && "$zig" build $(flags "$target") --prefix "$work/out") >&2
  touch "$work/out/.built"
  # Two builds can race here. The one that loses finds the other's, which is the same, and its own goes with $work.
  mv "$work/out" "$built" 2> /dev/null || [ -f "$built/.built" ]
}

case "${1:-}" in
  core)
    target="$(host_target)"
    library "$target"
    # Named by its file's name, or the linker names it by the path it was built at, which then ships in Comet.app.
    case "$(uname -s)" in
      Darwin) name=libcomet-vt.dylib && named=(-Wl,-install_name,"@rpath/$name") ;;
      *) name=libcomet-vt.so && named=(-Wl,-soname,"$name") ;;
    esac
    link=("$zig" cc -shared -O2 -target "$target" "${named[@]}" -DCOMET_SNAPSHOT_FORMAT="\"${GHOSTTY_COMMIT:0:12}\"" -I "$built/include" "$here/comet-vt.c" "$built/lib/libghostty-vt.a" -lc++ -o "$here/lib/$name.tmp")
    # What the library in vt/lib was linked from. A branch can pin another commit, so a time stamp cannot tell.
    linked="$(printf '%s\n' "${link[@]}" | cat - "$here/comet-vt.c" | digest)"
    mkdir -p "$here/lib"
    if [ ! -f "$here/lib/$name" ] || [ "$(cat "$here/lib/.linked" 2> /dev/null)" != "$linked" ]; then
      "${link[@]}"
      mv "$here/lib/$name.tmp" "$here/lib/$name"
      echo "$linked" > "$here/lib/.linked"
    fi
    echo "$here/lib/$name"
    ;;
  key) key "$(host_target)" ;;
  "") library "$(host_target)" && echo "$built" ;;
  *) library "$1" && echo "$built" ;;
esac
