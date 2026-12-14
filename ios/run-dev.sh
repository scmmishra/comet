#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
DERIVED="$ROOT/.derived"

echo "Building Comet (Mac Catalyst dev build)..."
xcodebuild \
  -project "$ROOT/Comet.xcodeproj" \
  -scheme Comet \
  -destination 'platform=macOS,variant=Mac Catalyst' \
  -configuration Debug \
  -derivedDataPath "$DERIVED" \
  CODE_SIGNING_ALLOWED=NO \
  build | tail -n 15

APP="$DERIVED/Build/Products/Debug-maccatalyst/Comet.app"
if [ ! -d "$APP" ]; then
  echo "Expected built app at $APP" >&2
  exit 1
fi

codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true

echo "Launching Comet iOS (Dev / Mac Catalyst)..."
open -n "$APP"
