#!/bin/bash
# Builds Comet.app and installs it in /Applications. If Comet is running, this updates it: Comet quits,
# the new app replaces the old one, and Comet opens again. The core runs apart from the app, so this also
# installs its launchd service and moves the core to the new code without cutting off a running turn.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
app="/Applications/Comet.app"
# Copied next to the installed app first, so the swap is a rename on one volume and never leaves half an app.
staged="/Applications/.Comet.app.new"
log="$HOME/.comet/update.log"
lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
# A terminal inside Comet inherits the core's variables, which may name the dev core. This script serves the installed one.
unset COMET_SOCKET COMET_INSTANCE COMET_HOME

"$repo/scripts/package.sh"
rm -rf "$staged"
ditto "$repo/dist/mac-arm64/Comet.app" "$staged"

# Prints the core's active turns, or nothing if no core answers.
active_turns() {
  local json
  json="$("$staged/Contents/Resources/bin/comet" core status --json 2> /dev/null)" || return 0
  printf '%s' "$json" | "$staged/Contents/Resources/bun" -e 'const s = JSON.parse(await Bun.stdin.text()); if (s.running) console.log(s.activeTurns ?? 0)' || true
}

# Picked now, since the question needs this terminal and the swap below may run in a session of its own.
active="$(active_turns)"
if [ -z "$active" ]; then
  core_step=start
elif [ "$active" -eq 0 ]; then
  core_step=restart
elif [ -t 0 ]; then
  read -r -p "Comet core has $active active turn(s). [w]ait for them to finish, [k]eep old core running, or [f]orce restart now? [w/k/f]: " answer
  case "$answer" in
    k|K) core_step=keep ;;
    f|F) core_step=force ;;
    *) core_step=drain ;;
  esac
else
  core_step=drain
fi

# Runs after the swap, with the new app's CLI.
apply_core_step() {
  local cli="$APP/Contents/Resources/bin/comet"
  "$cli" core install-service || true
  case "$CORE_STEP" in
    start) "$cli" core start ;;
    # A turn may have started since the check. restart refuses then, and the core drains instead.
    restart) "$cli" core restart || "$cli" core stop --when-idle --restart ;;
    force) "$cli" core restart --force ;;
    keep) echo "Leaving current core running until you restart it." ;;
    drain)
      echo "Comet core has $ACTIVE active turn(s); draining cleanly once turns finish."
      # The old core starts the new one as it exits, also while the app is closed. Nothing waits for it here, since
      # an agent in the core may have started this script.
      "$cli" core stop --when-idle --restart
      ;;
  esac
}
export -f apply_core_step
export APP="$app" CORE_STEP="$core_step" ACTIVE="$active"

if ! pgrep -f "^$app/Contents/MacOS/Comet" > /dev/null; then
  rm -rf "$app" && mv "$staged" "$app"
  # The installed app takes comet:// links, over a build in dist with the same bundle id.
  "$lsregister" -f "$app"
  echo "Installed $app"
  apply_core_step
  exit 0
fi

# This may run in one of Comet's own terminals, which close when Comet quits. The swap runs in a session of
# its own, so closing that terminal does not stop it. Quitting the app leaves the core running.
mkdir -p "$(dirname "$log")"
STAGED="$staged" LSREGISTER="$lsregister" perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash -c '
  set -euo pipefail
  echo "Updating Comet at $(date)"
  osascript -e "tell application id \"app.comet\" to quit"
  for _ in $(seq 1 60); do pgrep -f "^$APP/Contents/MacOS/Comet" > /dev/null || break; sleep 0.5; done
  if pgrep -f "^$APP/Contents/MacOS/Comet" > /dev/null; then echo "Comet did not quit, so it was not updated."; exit 1; fi
  rm -rf "$APP" && mv "$STAGED" "$APP"
  "$LSREGISTER" -f "$APP"
  apply_core_step || echo "The core step failed. The app starts a core when it opens."
  open "$APP"
  echo "Updated."
' > "$log" 2>&1 < /dev/null &
echo "Comet will quit, update and open again. The log is $log."
