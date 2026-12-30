#!/bin/bash
# Provides libghostty-vt into a shared checkout cache (prebuilt XCFramework on Apple targets, Zig build on Linux);
# `core` also links comet-vt.c into vt/lib; `key` and `core-key` print the host cache keys for CI.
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
    *) echo "vt/build.sh: no target for $(uname -sm)" >&2; exit 1 ;;
  esac
}

is_apple_target() {
  case "$1" in
    *-macos* | *-ios*) return 0 ;;
    *) return 1 ;;
  esac
}

pinned_zig() { sed -n 's/^zig = "\(.*\)"$/\1/p' "$here/../mise.toml" 2>/dev/null | head -1; }

zig_version=""
zig=""
resolve_zig_version() {
  [ -n "$zig_version" ] && return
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
}

require_zig() {
  resolve_zig_version
  if [ -z "$zig" ]; then
    zig="$(command -v zig 2>/dev/null || true)"
    [ -n "$zig" ] || { echo "vt/build.sh: Zig is missing. Run 'mise install', or set ZIG." >&2; exit 1; }
    zig_version="$("$zig" version)"
  fi
}

flags() { echo -Demit-lib-vt=true -Doptimize=ReleaseFast -Dsimd=true -Dtarget="$1" -Dcpu=baseline -Dversion-string="$GHOSTTY_VERSION" -Dapp-runtime=none -Demit-xcframework=false -Demit-themes=false; }
digest() { shasum -a 256 | cut -c1-12; }

key() {
  if is_apple_target "$1"; then
    echo "${GHOSTTY_COMMIT:0:12}-$1-$(printf '%s\n' xcframework "$GHOSTTY_XCFRAMEWORK_SHA256" | digest)"
  else
    resolve_zig_version
    echo "${GHOSTTY_COMMIT:0:12}-$1-$(printf '%s\n' "$GHOSTTY_SHA256" "$zig_version" "$(flags "$1")" | digest)"
  fi
}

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
  if is_apple_target "$target"; then
    printf '%s\n' "$(key "$target")" cc -shared -O2 -target "$target" "${named[@]}" -DCOMET_SNAPSHOT_FORMAT="\"${GHOSTTY_COMMIT:0:12}\"" -lc++ | cat - "$here/comet-vt.c" | digest
  else
    printf '%s\n' "$(key "$target")" -shared -O2 -target "$target" "${named[@]}" -DCOMET_SNAPSHOT_FORMAT="\"${GHOSTTY_COMMIT:0:12}\"" -lc++ | cat - "$here/comet-vt.c" | digest
  fi
}

extract_xcframework() {
  local target="$1" work="$2" slice lib thin=""
  case "$target" in
    aarch64-macos*) slice="macos-arm64_x86_64"; lib="libghostty-vt.a"; thin="arm64" ;;
    x86_64-macos*) slice="macos-arm64_x86_64"; lib="libghostty-vt.a"; thin="x86_64" ;;
    aarch64-ios) slice="ios-arm64"; lib="libghostty-vt-fat.a" ;;
    aarch64-ios-simulator) slice="ios-arm64-simulator"; lib="libghostty-vt-fat.a" ;;
    *) echo "vt/build.sh: no XCFramework slice for $target" >&2; exit 1 ;;
  esac
  curl -fsSL --retry 3 "$GHOSTTY_XCFRAMEWORK_URL" -o "$work/xcframework.zip"
  echo "$GHOSTTY_XCFRAMEWORK_SHA256  $work/xcframework.zip" | shasum -a 256 -c - > /dev/null || { echo "vt/build.sh: checksum mismatch" >&2; exit 1; }
  unzip -q "$work/xcframework.zip" "ghostty-vt.xcframework/$slice/*" -d "$work/extract"
  mkdir -p "$work/out/lib"
  cp -R "$work/extract/ghostty-vt.xcframework/$slice/Headers" "$work/out/include"
  local src="$work/extract/ghostty-vt.xcframework/$slice/$lib"
  if [ -n "$thin" ]; then
    lipo "$src" -thin "$thin" -output "$work/out/lib/libghostty-vt.a"
  else
    cp "$src" "$work/out/lib/libghostty-vt.a"
  fi
}

build_from_source() {
  local target="$1" work="$2" attempt
  require_zig
  curl -fsSL --retry 3 "$GHOSTTY_URL" -o "$work/source.tar.gz"
  echo "$GHOSTTY_SHA256  $work/source.tar.gz" | shasum -a 256 -c - > /dev/null || { echo "vt/build.sh: checksum mismatch" >&2; exit 1; }
  mkdir "$work/source" && tar -xzf "$work/source.tar.gz" -C "$work/source" --strip-components 1
  # Zig's git fetcher occasionally drops mid-packfile against codeberg.org; retrying keeps earlier fetched packages.
  for attempt in 1 2 3; do
    # shellcheck disable=SC2046
    if (cd "$work/source" && "$zig" build $(flags "$target") --prefix "$work/out") >&2; then
      return 0
    fi
    [ "$attempt" -lt 3 ] && sleep $((attempt * 5))
  done
  return 1
}

library() {
  built="$cache/$(key "$1")"
  [ -f "$built/.built" ] && return
  if ! is_apple_target "$1"; then
    require_zig
    built="$cache/$(key "$1")"
    [ -f "$built/.built" ] && return
  fi
  mkdir -p "$cache"
  local work; work="$(mktemp -d "$cache/.work.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$work'" EXIT
  if is_apple_target "$1"; then
    extract_xcframework "$1" "$work"
  else
    build_from_source "$1" "$work"
  fi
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
      if is_apple_target "$target"; then
        arch="${target%%-*}"; [ "$arch" = "aarch64" ] && arch="arm64"
        cc -shared -O2 -arch "$arch" -mmacosx-version-min=13.0 "${named[@]}" -DCOMET_SNAPSHOT_FORMAT="\"${GHOSTTY_COMMIT:0:12}\"" -I "$built/include" "$here/comet-vt.c" "$built/lib/libghostty-vt.a" -lc++ -o "$here/lib/$name.tmp"
      else
        require_zig
        linked="$(core_key "$target")"
        "$zig" cc -shared -O2 -target "$target" "${named[@]}" -DCOMET_SNAPSHOT_FORMAT="\"${GHOSTTY_COMMIT:0:12}\"" -I "$built/include" "$here/comet-vt.c" "$built/lib/libghostty-vt.a" -lc++ -o "$here/lib/$name.tmp"
      fi
      mv "$here/lib/$name.tmp" "$here/lib/$name"
      echo "$linked" > "$here/lib/.linked"
    fi
    echo "$here/lib/$name" ;;
  key) key "$(host_target)" ;;
  core-key) core_key "$(host_target)" ;;
  *) library "${1:-$(host_target)}"; echo "$built" ;;
esac
