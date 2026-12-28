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
3. Select your iPhone and press **Run** (`⌘R`).
4. On your Mac in Comet Settings → Devices, enable **Allow my other devices**, click **Add a device**, and scan the QR code from the iPhone app.

## Send a build to TestFlight

```sh
mise run testflight
```

It builds what is on `origin/main`, in a copy of the repo of its own, so work in progress in the checkout never reaches a build. It tests `CometKit`, raises the build number, archives the app, pushes the new number to `main` and uploads. Once Apple has processed the build, it adds the build to the Friends group and submits it for review. "What to Test" lists the `feat(ios)`, `fix(ios)` and `perf(ios)` commits since the last build in the group. The testers get the build once Apple approves it.

Apple reviews one build of a version at a time, so the command stops at once while an earlier build is still in review.

The upload uses the Apple account signed in to Xcode. The rest uses an App Store Connect API key, which you set up once:

1. In App Store Connect, open Users and Access → Integrations → App Store Connect API → Team Keys, and make a key with the App Manager role.
2. Move the downloaded file to `~/.appstoreconnect/private_keys/AuthKey_<key id>.p8`, and run `chmod 600` on it. Apple lets you download it only once.
3. Write the key ID and the issuer ID from the same page to `~/.appstoreconnect/comet.json`: `{ "keyId": "…", "issuerId": "…" }`.

## Scenes (Debug builds)

A Debug build opens in a fixed state, with demo data and no Mac, when `COMET_SCENE` names a scene. It uses no Keychain and makes no connection. `COMET_SCENE_WORST=1` swaps in long names, counts, descriptions and commands. A thread scene draws the rows the core would send for its items. `thread-rich`, `thread-working` and `thread-system` have no rows, as from a core that sends none, so they draw their items flat.

[Debug/Scenes.swift](CometApp/Debug/Scenes.swift) lists the scenes.

On an iPad simulator, every scene draws the iPad layout. The `ipad-` scenes set its sidebar and its window. iPadOS's windowed mode refuses a change of orientation, so `COMET_SCENE_LANDSCAPE=1` draws the app at the landscape size of an 11-inch iPad, scaled down in the middle of the portrait screen, with no status bar and no safe area insets. `ipad-stage` and `ipad-split` are always drawn that way, in an 880 pt and a 592 pt window. The `ipad-resize` scenes go from the full width to 592 pt and back, 5 seconds apart, with Review, a new thread, a sheet or the past threads open. The `past-threads` scenes show a project's past threads in a sheet on the phone and over the sidebar's list on the iPad. `ipad-past-threads` shows them beside an open thread, and `ipad-past-opened` opens the second one after a second. `ipad-sidebar-open` slides the sidebar over the thread, so it shows only in portrait. `ipad-space` and `ipad-subagent` open Space details, in a third column in landscape and over the thread in portrait. The `ipad-model` scenes open the model popover on the composer's chip. `ipad-review-pick` picks, after a second, the last file in Review's list that starts folded, which opens it. `ipad-space-swipe` holds Space details 120 pt to the right, as a finger would mid-swipe. `ipad-keys` and `ipad-no-thread-keys` draw as with a hardware keyboard attached: the `/` list with its keys and its second row picked, and the ⌘T hint. Every other scene draws as with no hardware keyboard. The `mac-sheet` scenes show the Mac's details in a popover in the iPad layout. The system draws a popover outside the scaled landscape canvas, so check the popover scenes in portrait.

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
