# Comet iOS (Beta)

Native iOS 26 companion for Comet (`CometKit` Swift Package + `CometApp` SwiftUI client).

## Run on the Mac (Mac Catalyst)

No Apple Developer Team or iOS Simulator is needed. `run-dev.sh` builds the app for Mac Catalyst and opens it in an iPhone-sized (`393×852`) window:

```sh
./ios/run-dev.sh
```

Pair it with Comet on the Mac as you would a phone, or turn on Settings → Demo Data. A Debug build also opens any scene below: `open -n --env COMET_SCENE=thread ios/.derived/Build/Products/Debug-maccatalyst/Comet.app`.

## Run on your iPhone

1. Open [Comet.xcodeproj](Comet.xcodeproj) in Xcode.
2. Select the **Comet** target → **Signing & Capabilities**, choose your Apple Team, and set a unique bundle identifier (e.g. `com.<your-name>.comet`).
3. Select **Shivam’s iPhone** and press **Run** (`⌘R`).
4. On your Mac in Comet Settings → Devices, enable **Allow my other devices**, click **Add a device**, and scan the QR code from the iPhone app.

## Scenes (Debug builds)

A Debug build opens in a fixed state, with demo data and no Mac, when `COMET_SCENE` names a scene. It uses no Keychain and makes no connection. `COMET_SCENE_WORST=1` swaps in long names, counts, descriptions and commands. A thread scene draws the rows the core would send for its items. `thread-rich`, `thread-working` and `thread-system` have no rows, as from a core that sends none, so they draw their items flat.

Scenes: `home`, `home-swiped`, `home-search`, `home-search-empty`, `home-filter`, `home-connecting`, `home-reconnecting`, `home-disconnected`, `home-revoked`, `home-empty`, `home-toast`, `home-error`, `first-run`, `settings`, `settings-demo`, `appearance`, `thread`, `thread-rich`, `thread-working`, `thread-send-swipe`, `thread-send-armed`, `thread-permission`, `thread-question`, `thread-queued`, `thread-system`, `thread-changes-long`, `thread-scrolled`, `thread-scroll-end`, `thread-scroll-end-new`, `thread-scroll-end-jump`, `thread-history-error`, `thread-compacting`, `thread-compacted`, `thread-loading`, `thread-loading-slow`, `thread-large`, `thread-pages`, `thread-pages-top`, `thread-pages-arrive`, `thread-empty`, `thread-mention`, `thread-mention-empty`, `thread-skills`, `thread-skill-pick`, `thread-skill-hint`, `thread-skill-picked`, `thread-error`, `thread-folded`, `thread-fold-open`, `thread-stopped`, `thread-working-rows`, `thread-running`, `thread-self-started`, `thread-images`, `composer-images`, `image-viewer`, `space-sheet`, `space-sheet-empty`, `space-running`, `subagent`, `subagent-done`, `review`, `review-loading`, `review-empty`, `review-error`, `model-sheet`, `model-sheet-codex`, `model-sheet-not-ready`, `model-sheet-long`, `model-sheet-efforts`, `new-thread`, `new-thread-empty`, `new-thread-skills`, `new-thread-skill-hint`, `new-thread-model`, `folders`, `folders-error`, `mac-sheet`, `mac-sheet-demo`, `pair-scan`, `pair-scan-error`, `pair-manual`, `pair-connecting`, `pair-confirm`, `pair-failed`. `Debug/Scenes.swift` lists them.

```sh
xcodebuild -project ios/Comet.xcodeproj -scheme Comet -destination 'platform=iOS Simulator,name=iPhone 17' -configuration Debug -derivedDataPath ios/.derived CODE_SIGNING_ALLOWED=NO build
xcrun simctl boot "iPhone 17"
xcrun simctl install booted ios/.derived/Build/Products/Debug-iphonesimulator/Comet.app
SIMCTL_CHILD_COMET_SCENE=home xcrun simctl launch --terminate-running-process booted com.shivammishra.comet
xcrun simctl io booted screenshot /tmp/home.png
```

`xcrun simctl ui booted appearance light` switches the simulator to light mode.

## File type icons

The composer's file picker draws the Mac app's file type icons, from Material Icon Theme through OpenCode's `@opencode/ui`. `ios/scripts/file-icons.py` writes the name mapping into `CometKit/Sources/CometKit/FileIcons/FileIconCatalog.swift` and each icon it can return into `CometApp/Assets.xcassets/FileTypes/`. Run it again, with the path to `packages/ui`, to update them. Commit what it writes.

## Tests

```bash
swift test --package-path ios/CometKit
```
