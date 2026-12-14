# Comet iOS (Beta)

Native iOS 26 companion for Comet (`CometKit` Swift Package + `CometApp` SwiftUI client).

## Run locally on Mac (Dev Mode → local Comet core)

No Apple Developer Team or iOS Simulator download needed — builds as an iPhone-sized (`393×852`) Mac Catalyst window and connects straight to your running local Comet core Unix socket (`~/.comet/run/core.sock`, `~/.comet/native/run/core.sock`, or `/tmp/cs-*/core.sock`):

```sh
./ios/run-dev.sh
```

You can also pass `COMET_SOCKET=/path/to/core.sock open -n ios/.derived/Build/Products/Debug-maccatalyst/Comet.app`.

## Run on your iPhone

1. Open [Comet.xcodeproj](Comet.xcodeproj) in Xcode.
2. Select the **Comet** target → **Signing & Capabilities**, choose your Apple Team, and set a unique bundle identifier (e.g. `com.<your-name>.comet`).
3. Select **Shivam’s iPhone** and press **Run** (`⌘R`).
4. On your Mac in Comet Settings → Devices, enable **Allow my other devices**, click **Add a device**, and scan the QR code from the iPhone app.

## Tests

```bash
swift test --package-path ios/CometKit
```
