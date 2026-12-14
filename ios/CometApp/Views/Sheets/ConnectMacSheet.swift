import CometKit
import SwiftUI

struct ConnectMacSheet: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: CometStore

    @State private var showManual = false
    @State private var showScanner = false
    @State private var host = ""
    @State private var portText = "7420"
    @State private var code = ""
    @State private var deviceName = UIDevice.current.name
    @State private var localSockets: [LocalSocketCandidate] = []

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                switch store.connectionState {
                case .pairingPending(let confirmCode, let hostname):
                    pairingConfirmView(confirmCode: confirmCode, hostname: hostname)
                case .connecting(let target):
                    connectingView(target: target)
                default:
                    defaultConnectView
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 24)
            .padding(.bottom, 28)
        }
        .background(CometTheme.card(scheme).ignoresSafeArea())
        .fullScreenCover(isPresented: $showScanner) {
            QRScannerView(
                onScanned: { uri in
                    showScanner = false
                    store.pair(uri: uri, deviceName: deviceName)
                },
                onCancel: {
                    showScanner = false
                }
            )
        }
        .onAppear {
            localSockets = RemoteConnection.discoverLocalSockets()
        }
        .onChange(of: store.connectionState.isConnected) { _, isConnected in
            if isConnected && !store.demoMode {
                dismiss()
            }
        }
    }

    private func pairingConfirmView(confirmCode: String, hostname: String) -> some View {
        VStack(spacing: 16) {
            Text("Approve on \(hostname)")
                .font(.system(size: 20, weight: .bold))
                .foregroundStyle(CometTheme.fg(scheme))

            Text("Confirm this code matches Comet Settings → Devices on your Mac, then click Approve.")
                .font(.system(size: 14))
                .foregroundStyle(CometTheme.fg2(scheme))
                .multilineTextAlignment(.center)

            Text(confirmCode)
                .font(.system(size: 34, weight: .bold, design: .monospaced))
                .tracking(3)
                .foregroundStyle(CometTheme.fg(scheme))
                .padding(.vertical, 18)
                .frame(maxWidth: .infinity)
                .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 18))

            Button {
                store.cancelPairing()
            } label: {
                Text("Cancel")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(CometTheme.fg(scheme))
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(CometTheme.raised(scheme), in: Capsule())
            }
            .buttonStyle(.plain)
        }
    }

    private func connectingView(target: String) -> some View {
        VStack(spacing: 16) {
            ProgressView()
                .controlSize(.large)
            Text("Connecting to \(target)…")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(CometTheme.fg(scheme))
            Button {
                store.cancelPairing()
            } label: {
                Text("Cancel")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(CometTheme.fg(scheme))
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(CometTheme.raised(scheme), in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.top, 16)
    }

    private var defaultConnectView: some View {
        VStack(spacing: 14) {
            VStack(spacing: 6) {
                Text("Connect to Remote Mac")
                    .font(.system(size: 20, weight: .bold))
                    .foregroundStyle(CometTheme.fg(scheme))
                Text(subtitleText)
                    .font(.system(size: 13.5))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .multilineTextAlignment(.center)
            }

            if let error = store.lastError, !error.isEmpty {
                Text(error)
                    .font(.system(size: 13))
                    .foregroundStyle(CometTheme.red)
                    .multilineTextAlignment(.center)
                    .padding(10)
                    .frame(maxWidth: .infinity)
                    .background(CometTheme.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
            }

            if let mac = store.connectionState.pairedMac {
                VStack(spacing: 0) {
                    kvRow(label: "Host", value: mac.displayHost)
                    Divider().padding(.horizontal, 14)
                    kvRow(label: "Status", value: statusDescription)
                    if let ver = store.coreVersion {
                        Divider().padding(.horizontal, 14)
                        kvRow(label: "Core", value: ver)
                    }
                }
                .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 18))
            }

            if showManual {
                VStack(spacing: 10) {
                    TextField("Mac Tailscale host or IP", text: $host)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 14))

                    HStack(spacing: 10) {
                        TextField("Pairing code (ABCD-1234)", text: $code)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .padding(12)
                            .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 14))

                        TextField("Port", text: $portText)
                            .keyboardType(.numberPad)
                            .frame(width: 78)
                            .padding(12)
                            .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
                    }

                    TextField("Device name", text: $deviceName)
                        .padding(12)
                        .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 14))

                    Button {
                        let port = Int(portText) ?? CometProtocol.defaultPort
                        store.pairManual(host: host, port: port, code: code, deviceName: deviceName)
                    } label: {
                        Text("Pair with Code")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(CometTheme.fg(scheme))
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(CometTheme.raised(scheme), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            } else {
                Button {
                    showManual = true
                } label: {
                    Text("Set Up Manually")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(CometTheme.fg(scheme))
                        .frame(maxWidth: .infinity)
                        .frame(height: 48)
                        .background(CometTheme.raised(scheme), in: Capsule())
                        .overlay(Capsule().stroke(CometTheme.hairline(scheme), lineWidth: 0.5))
                }
                .buttonStyle(.plain)
            }

            Button {
                showScanner = true
            } label: {
                Label("Pair via QR Code", systemImage: "qrcode.viewfinder")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(CometTheme.blue, in: Capsule())
            }
            .buttonStyle(.plain)

            if store.connectionState.pairedMac != nil {
                Button(role: .destructive) {
                    if store.demoMode {
                        store.exitDemoMode()
                    } else if store.isLocalDevMode {
                        store.disconnectLocalCore()
                    } else {
                        store.unpair()
                    }
                } label: {
                    Text(store.demoMode ? "Exit Demo Mode" : (store.isLocalDevMode ? "Disconnect Local Core" : "Unpair This Mac"))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CometTheme.red)
                        .padding(.top, 4)
                }
                .buttonStyle(.plain)
            }

            #if DEBUG || targetEnvironment(macCatalyst) || targetEnvironment(simulator)
            localCoreSection
            #endif
        }
    }

    @ViewBuilder
    private var localCoreSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("LOCAL MAC CORE (DEV)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(CometTheme.fg3(scheme))
                Spacer()
                Button("Refresh") {
                    localSockets = RemoteConnection.discoverLocalSockets()
                }
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(CometTheme.cometBlue)
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 4)

            if localSockets.isEmpty {
                Text("No local core socket found. Start Comet or run `mise run dev`.")
                    .font(.system(size: 12.5))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(localSockets.enumerated()), id: \.element.id) { idx, sock in
                        Button {
                            store.connectLocalCore(socketPath: sock.path)
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(sock.label)
                                        .font(.system(size: 14, weight: .medium))
                                        .foregroundStyle(CometTheme.fg(scheme))
                                    Text(sock.path)
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(CometTheme.fg3(scheme))
                                        .lineLimit(1)
                                }
                                Spacer()
                                Image(systemName: "bolt.fill")
                                    .font(.system(size: 12))
                                    .foregroundStyle(CometTheme.green)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                        }
                        .buttonStyle(.plain)
                        if idx < localSockets.count - 1 {
                            Divider().padding(.horizontal, 14)
                        }
                    }
                }
                .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 16))
            }
        }
        .padding(.top, 8)
    }

    private var subtitleText: String {
        if store.connectionState.isConnected {
            return "Connected over encrypted Tailscale WireGuard."
        }
        return "Open Comet Settings → Devices on your Mac, then scan the QR code or enter its address."
    }

    private var statusDescription: String {
        switch store.connectionState {
        case .connected: return store.demoMode ? "Demo Preview" : "Live"
        case .reconnecting(_, let r): return r
        case .disconnected(_, let r): return r
        default: return "Not connected"
        }
    }

    private func kvRow(label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 13.5))
                .foregroundStyle(CometTheme.fg2(scheme))
            Spacer()
            Text(value)
                .font(.system(size: 12.5, design: .monospaced))
                .foregroundStyle(CometTheme.fg(scheme))
                .lineLimit(1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }
}
