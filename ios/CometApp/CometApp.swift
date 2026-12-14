import CometKit
import SwiftUI

@main
struct CometApp: App {
    @State private var store = CometStore()
    @AppStorage("comet.theme") private var themeRaw = "dark"

    var body: some Scene {
        WindowGroup {
            RootView(store: store, themeRaw: $themeRaw)
                .preferredColorScheme(themeRaw == "light" ? .light : .dark)
                .onOpenURL { url in
                    store.pair(uri: url.absoluteString, deviceName: UIDevice.current.name)
                }
        }
        #if targetEnvironment(macCatalyst)
        .defaultSize(width: 393, height: 852)
        #endif
    }
}
