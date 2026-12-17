import CometKit
import SwiftUI

struct ConnectionStatusLine: View {
    let connection: ConnectionState
    let connectedLabel: String
    var size: CGFloat = 13

    var body: some View {
        HStack(spacing: 6) {
            ConnectionDot(connection: connection, size: size * 0.55)
            Text(connection.label(connected: connectedLabel))
                .cometFont(size)
                .foregroundStyle(CometTheme.fg2)
        }
    }
}

struct ConnectionDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let connection: ConnectionState
    let size: CGFloat
    @State private var dimmed = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .opacity(pulses && dimmed ? 0.35 : 1)
            .animation(pulses && !reduceMotion ? .easeInOut(duration: 0.7).repeatForever() : .default, value: dimmed)
            .onAppear { dimmed = true }
    }

    private var pulses: Bool {
        switch connection {
        case .connecting, .connectingToMac, .pairingPending, .reconnecting: true
        case .unpaired, .connected, .disconnected, .revoked, .pairingFailed: false
        }
    }

    private var color: Color {
        switch connection {
        case .connected: CometTheme.green
        case .connecting, .connectingToMac, .pairingPending, .reconnecting: CometTheme.amber
        case .disconnected, .revoked, .unpaired, .pairingFailed: CometTheme.red
        }
    }
}

extension ConnectionState {
    func label(connected: String = "Connected") -> String {
        switch self {
        case .connected: connected
        case .connecting, .connectingToMac, .pairingPending: "Connecting…"
        case .reconnecting: "Reconnecting…"
        case .disconnected: "Disconnected"
        case .revoked, .unpaired, .pairingFailed: "Not paired"
        }
    }
}
