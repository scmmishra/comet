import SwiftUI

struct CapsuleButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    enum Kind {
        case primary
        case secondary
        case quiet
    }

    var kind: Kind = .primary
    var height: CGFloat = 50
    var fill = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .cometFont(kind == .primary || kind == .secondary ? 16.5 : 15, weight: kind == .quiet ? .medium : .semibold)
            .tracking(-0.16)
            .foregroundStyle(foreground)
            .padding(.horizontal, 24)
            .padding(.vertical, 8)
            .frame(maxWidth: fill ? .infinity : nil)
            .frame(minHeight: kind == .quiet ? 40 : height)
            .background(background, in: Capsule())
            .contentShape(Capsule())
            .opacity(isEnabled ? 1 : 0.4)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.snappy(duration: 0.14), value: configuration.isPressed)
    }

    private var foreground: Color {
        switch kind {
        case .primary: .white
        case .secondary: CometTheme.fg
        case .quiet: CometTheme.fg2
        }
    }

    private var background: Color {
        switch kind {
        case .primary: CometTheme.accentFill
        case .secondary: CometTheme.fill2
        case .quiet: .clear
        }
    }
}

struct MiniButtonStyle: ButtonStyle {
    var primary = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .cometFont(13.5, weight: .semibold)
            .foregroundStyle(primary ? .white : CometTheme.fg)
            .padding(.horizontal, 16)
            .frame(minHeight: 32)
            .background(primary ? CometTheme.accentFill : CometTheme.fill2, in: Capsule())
            .contentShape(Capsule())
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
