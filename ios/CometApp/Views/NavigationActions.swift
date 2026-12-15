import CometKit
import SwiftUI

// The moves that buttons, rows and keyboard shortcuts share, with the animation each one runs with.
@MainActor
extension Binding where Value == Navigation<ActiveSheet> {
    private static var move: Animation { .snappy(duration: 0.25) }

    func startNewThread(in project: String? = nil, on store: CometStore) {
        withAnimation(Self.move) { wrappedValue.startNewThread(in: project, on: store) }
    }

    func close(_ tabId: String, on store: CometStore) {
        withAnimation(Self.move) { wrappedValue.close(tabId, on: store) }
    }
}
