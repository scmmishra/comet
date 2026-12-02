#!/bin/bash
# Tests the native tests. cargo-mutants makes one small change to the code at a time, a mutant, and runs the tests
# on each. It lists each mutant no test notices. With no arguments it takes the lines changed since the last
# commit, and with a commit the lines changed since that one. Any other arguments go to cargo-mutants as they
# are, such as `--file src/tabs.rs`. It fails when a mutant goes unnoticed.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"

if ! command -v cargo-mutants > /dev/null; then
  echo "cargo-mutants is not installed. Install it with: cargo install --locked cargo-mutants" >&2
  exit 1
fi

# cargo-mutants copies only native/, where the tests that read ../protocol and start the core in ../core fail.
# So the mutants run in a copy of the whole repo, which also keeps them out of the files being worked on.
# cp -c clones each file on APFS, so the copy takes no room, and -p keeps the times that tell Cargo Rune is built.
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
echo "Copying the repo…"
cp -cRp "$repo" "$scratch/comet"
cd "$scratch/comet/native"

if [ $# -eq 0 ] || [[ "$1" != -* ]]; then
  since="${1:-HEAD}"
  shift || true
  # A file Git does not know yet is in no diff until Git is told of it.
  git add --intent-to-add src
  # Paths as cargo-mutants names them, from native/.
  git diff --relative "$since" -- src > "$scratch/changes.diff"
  if [ ! -s "$scratch/changes.diff" ]; then
    echo "No native code changed since $since."
    exit 0
  fi
  set -- --in-diff "$scratch/changes.diff" "$@"
fi

cargo mutants --in-place "$@"
