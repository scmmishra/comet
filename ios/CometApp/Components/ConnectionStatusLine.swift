import CometKit
import SwiftUI

struct ConnectionStatusLine: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let connection: ConnectionState
    let connectedLabel: String
    var size: CGFloat = 13
    @State private var dimmed = false

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: size * 0.55, height: size * 0.55)
                .opacity(pulses && dimmed ? 0.35 : 1)
                .animation(pulses && !reduceMotion ? .easeInOut(duration: 0.7).repeatForever() : .default, value: dimmed)
            Text(label)
                .font(.system(size: size))
                .foregroundStyle(CometTheme.fg2)
        }
        .onAppear { dimmed = true }
    }

    private var pulses: Bool {
        switch connection {
        case .connecting, .connectingToMac, .pairingPending, .reconnecting: true
        case .unpaired, .connected, .disconnected, .revoked, .pairingFailed: false
        }
    }

    private var label: String {
        switch connection {
        case .connected: connectedLabel
        case .connecting, .connectingToMac, .pairingPending: "Connecting…"
        case .reconnecting: "Reconnecting…"
        case .disconnected: "Disconnected"
        case .revoked, .unpaired, .pairingFailed: "Not paired"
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
