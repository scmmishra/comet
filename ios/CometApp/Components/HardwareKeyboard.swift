import GameController
import SwiftUI

extension EnvironmentValues {
    // A hardware keyboard is attached, so the views show the keys that work with it.
    @Entry var hardwareKeyboard = false
}

// Game Controller is the one framework that says whether a hardware keyboard is attached, and it says so before a key
// is pressed.
struct HardwareKeyboardWatch: ViewModifier {
    @State private var attached = GCKeyboard.coalesced != nil

    func body(content: Content) -> some View {
        content
            .environment(\.hardwareKeyboard, shown)
            .onReceive(NotificationCenter.default.publisher(for: .GCKeyboardDidConnect)) { _ in attached = true }
            .onReceive(NotificationCenter.default.publisher(for: .GCKeyboardDidDisconnect)) { _ in attached = GCKeyboard.coalesced != nil }
    }

    // A debug scene draws the same with or without the Mac's keyboard attached to the simulator.
    private var shown: Bool {
        #if DEBUG
        if let scene = DebugScene.current { return scene.hasHardwareKeyboard }
        #endif
        return attached
    }
}
