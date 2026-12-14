import SwiftUI

struct SendButton: View {
    enum Mode {
        case send
        case empty
        case stop
    }

    let mode: Mode
    let onSend: () -> Void
    let onStop: () -> Void

    var body: some View {
        Button(action: mode == .stop ? onStop : onSend) {
            Image(systemName: mode == .stop ? "stop.fill" : "arrow.up")
                .font(.system(size: mode == .stop ? 13 : 16, weight: .bold))
                .foregroundStyle(foreground)
                .frame(width: 34, height: 34)
                .background(background, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(mode == .empty)
        .accessibilityLabel(mode == .stop ? "Stop" : "Send")
    }

    private var foreground: Color {
        switch mode {
        case .send: .white
        case .empty: CometTheme.fg3
        case .stop: CometTheme.ground
        }
    }

    private var background: Color {
        switch mode {
        case .send: CometTheme.accent
        case .empty: CometTheme.fill2
        case .stop: CometTheme.fg
        }
    }
}
