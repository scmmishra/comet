import CometKit
import SwiftUI

@main
struct CometApp: App {
    @State private var store: CometStore
    @AppStorage(Appearance.storageKey) private var appearance: Appearance = .auto

    init() {
        #if DEBUG
        if let scene = DebugScene.current {
            _store = State(initialValue: scene.makeStore())
            return
        }
        #endif
        _store = State(initialValue: CometStore())
    }

    var body: some Scene {
        WindowGroup {
            RootView(store: store)
                .onChange(of: appearance, initial: true) { _, appearance in appearance.apply() }
                .onOpenURL { url in
                    guard url.host == "pair" else { return }
                    store.pair(uri: url.absoluteString, deviceName: UIDevice.current.name)
                }
        }
        #if targetEnvironment(macCatalyst)
        .defaultSize(width: 393, height: 852)
        #endif
    }
}
