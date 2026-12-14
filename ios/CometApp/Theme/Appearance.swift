import SwiftUI
import UIKit

enum Appearance: String, CaseIterable, Identifiable {
    case auto
    case light
    case dark

    static let storageKey = "comet.appearance"

    var id: Self { self }

    var label: String {
        switch self {
        case .auto: "Auto"
        case .light: "Light"
        case .dark: "Dark"
        }
    }

    var interfaceStyle: UIUserInterfaceStyle {
        switch self {
        case .auto: .unspecified
        case .light: .light
        case .dark: .dark
        }
    }

    // SwiftUI's preferredColorScheme never passes a change back to nil into a presented sheet, so a sheet stays in the last forced scheme. The window style reaches every view in the window.
    @MainActor
    func apply() {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows {
                window.overrideUserInterfaceStyle = interfaceStyle
            }
        }
    }
}
