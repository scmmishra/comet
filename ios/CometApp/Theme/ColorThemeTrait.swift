import CometKit
import SwiftUI
import UIKit

// The theme is a trait of the window, beside light and dark, so every view and sheet in it takes a new one at once. A
// colour made from traits resolves again when a trait that affects colours changes.
private struct ColorThemeTrait: UITraitDefinition {
    static let defaultValue = ColorTheme.comet
    static let affectsColorAppearance = true
}

extension UITraitCollection {
    var colorTheme: ColorTheme { self[ColorThemeTrait.self] }

    convenience init(colorTheme: ColorTheme, dark: Bool) {
        self.init {
            $0[ColorThemeTrait.self] = colorTheme
            $0.userInterfaceStyle = dark ? .dark : .light
        }
    }
}

private struct ColorThemeKey: UITraitBridgedEnvironmentKey {
    static let defaultValue = ColorTheme.comet

    static func read(from traits: UITraitCollection) -> ColorTheme { traits.colorTheme }
    static func write(to traits: inout any UIMutableTraits, value: ColorTheme) { traits[ColorThemeTrait.self] = value }
}

extension EnvironmentValues {
    // For a view that draws an image in the theme's colours. A colour needs none of this.
    var colorTheme: ColorTheme {
        get { self[ColorThemeKey.self] }
        set { self[ColorThemeKey.self] = newValue }
    }
}

extension ColorTheme {
    @MainActor
    func apply() {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows {
                window.traitOverrides[ColorThemeTrait.self] = self
                window.tintColor = UIColor(CometTheme.accent)
            }
        }
    }
}
