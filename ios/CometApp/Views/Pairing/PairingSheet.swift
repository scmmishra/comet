import CometKit
import SwiftUI

// Every pairing step after the scan. The step follows the store's connection, so a `comet://pair` link shows the
// same steps as a code typed here.
struct PairingSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: CometStore
    let onScan: () -> Void

    @State private var form = ManualPairing(deviceName: UIDevice.current.name)
    @State private var height: CGFloat = 420
    // A cancelled pairing may connect to the paired Mac again, which must not close the form.
    @State private var cancelled = false

    var body: some View {
        content
            .padding(.horizontal, 16)
            .padding(.bottom, 20)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            .frame(maxHeight: .infinity, alignment: .top)
            .background(CometTheme.sheet)
            .presentationDetents([.height(height)])
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(34)
            .interactiveDismissDisabled(waiting)
            .animation(.snappy(duration: 0.25), value: height)
            .onChange(of: store.connectionState.isConnected) { _, connected in
                if connected, !cancelled { dismiss() }
            }
            .onChange(of: waiting) { _, waiting in
                if waiting { cancelled = false }
            }
            .onDisappear {
                if case .pairingFailed = store.connectionState { store.cancelPairing() }
            }
    }

    @ViewBuilder
    private var content: some View {
        switch store.connectionState {
        case .connecting(let host):
            PairingProgressView(title: "Connecting…", detail: host, status: "Reaching your Mac over Tailscale", onCancel: cancel)
        case .connectingToMac(let mac):
            PairingProgressView(title: "Connecting…", detail: mac.displayHost, status: "Reaching your Mac over Tailscale", onCancel: cancel)
        case .pairingPending(let code, let hostname):
            PairingProgressView(
                title: "Approve on \(hostname)",
                detail: "Check that Comet on your Mac shows this code, then click Approve there.",
                code: code,
                status: "Waiting for your Mac…",
                onCancel: cancel
            )
        case .pairingFailed(let reason):
            PairingFailedView(reason: reason, onRetry: cancel, onScan: onScan)
        case .unpaired, .connected, .reconnecting, .disconnected, .revoked:
            ManualPairingView(form: $form, onPair: { store.pairManual(form) }, onClose: { dismiss() })
        }
    }

    private func cancel() {
        cancelled = true
        store.cancelPairing()
    }

    private var waiting: Bool {
        switch store.connectionState {
        case .connecting, .connectingToMac, .pairingPending: true
        case .unpaired, .connected, .reconnecting, .disconnected, .revoked, .pairingFailed: false
        }
    }
}
