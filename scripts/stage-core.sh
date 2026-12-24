#!/bin/bash
# Stages what Comet.app carries to run its core in dist/stage: the core and its CLI, each compiled ahead of
# time, the files the core reads while it runs and the Bun binary that runs it. `package.sh` copies it into the bundle.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
bun="${COMET_BUN:-$(command -v bun)}"
stage="$repo/dist/stage"
cd "$repo"

rm -rf "$stage"
mkdir -p "$stage/core"
# The build checks types, so it needs the development packages too.
"$bun" install --frozen-lockfile
# Only the Bun that compiled a program runs it, and `$stage/bun` is a copy of that one. The program leaves Bun
# out, so `process.execPath` is still a whole Bun, which installs plugins. Plugins load from disk.
for program in main cli; do
  "$bun" compile --no-compile-runtime --aot-allow-code-from-disk "core/src/$program.ts" --outfile "$stage/core/$program.aot"
done

# A plugin is built on the user's Mac, against the plugin package and Solid.
for package in protocol plugin core; do
  mkdir -p "$stage/core/$package"
  cp "$package/package.json" "$stage/core/$package/"
done
for package in protocol plugin; do
  rsync -a --exclude '*.test.ts' --exclude 'test-*.ts' "$package/src" "$stage/core/$package/"
done
cp bun.lock "$stage/core/"
# A production install takes the lockfile as frozen, so the root package.json goes as it is.
cp package.json "$stage/core/"
(cd "$stage/core" && "$bun" install --production --linker hoisted --filter @comet/plugin)
mkdir -p "$stage/core/core/src"
cp scripts/launchd-main.ts "$stage/core/core/src/main.ts"
cp "$(readlink -f "$bun")" "$stage/bun"
# At the path `core/src/engine/terminal/vt.ts` loads it from.
vt/build.sh core > /dev/null
mkdir -p "$stage/core/vt/lib"
cp vt/lib/libcomet-vt.dylib "$stage/core/vt/lib/"
