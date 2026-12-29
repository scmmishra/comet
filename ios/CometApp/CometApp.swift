import CometKit
import CometPush
import SwiftUI

@main
struct CometApp: App {
    @UIApplicationDelegateAdaptor private var appDelegate: AppDelegate
    @State private var store: CometStore
    @AppStorage(Appearance.storageKey) private var appearance: Appearance = .auto
    @AppStorage(ColorTheme.storageKey) private var colorTheme: ColorTheme = .comet

    init() {
        CometCommands.takeFindKeys()
        #if DEBUG
        if let scene = DebugScene.current {
            _store = State(initialValue: scene.makeStore())
            return
        }
        #endif
        let store = CometStore(drafts: FileDraftStore.standard(), pushKeys: KeychainPushKeys(group: Self.pushGroup))
        _store = State(initialValue: store)
        appDelegate.store = store
    }

    private static let pushGroup = Bundle.main.object(forInfoDictionaryKey: "CometPushGroup") as? String ?? ""

    private var wantsPush: Bool { store.notificationsOn && store.connectionState.pairedMac != nil }

    private var shownTheme: ColorTheme {
        #if DEBUG
        DebugScene.colorTheme ?? colorTheme
        #else
        colorTheme
        #endif
    }

    var body: some Scene {
        WindowGroup {
            RootView(store: store)
                #if DEBUG
                .modifier(SceneCanvas(scene: DebugScene.current))
                #endif
                .onChange(of: appearance, initial: true) { _, appearance in appearance.apply() }
                .onChange(of: shownTheme, initial: true) { _, theme in theme.apply() }
                .onChange(of: store.macColorTheme) { _, theme in
                    if let theme { colorTheme = theme }
                }
                .onChange(of: wantsPush, initial: true) { _, wanted in appDelegate.setPushRegistered(wanted) }
                .onOpenURL { url in
                    guard url.host == "pair" else { return }
                    store.pair(uri: url.absoluteString, deviceName: UIDevice.current.name)
                }
        }
        .commands { CometCommands() }
        #if targetEnvironment(macCatalyst)
        .defaultSize(width: 393, height: 852)
        #endif
    }
}
