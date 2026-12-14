import Foundation
import Network

public enum ConnectionEvent: Sendable {
    case connecting(host: String)
    case pairingPending(confirmCode: String, hostname: String, expiresAt: Date)
    case connected(mac: PairedMac, coreVersion: String)
    case message(IncomingMessage)
    case reconnecting(reason: String)
    case disconnected(reason: String, revoked: Bool)
}

public enum ConnectionMode: Sendable {
    case auth(PairedMac)
    case pair(host: String?, ip: String?, port: Int, pairingCode: String, deviceName: String)
    case localUnix(path: String)
}

public struct LocalSocketCandidate: Sendable, Equatable, Identifiable {
    public let label: String
    public let path: String

    public var id: String { path }

    public init(label: String, path: String) {
        self.label = label
        self.path = path
    }
}

public final actor RemoteConnection {
    private let credentials: CredentialStoring
    private let onEvent: @Sendable (ConnectionEvent) -> Void
    private let decoder = JSONDecoder()

    private var connection: NWConnection?
    private var unixRelay: LocalUnixRelay?
    private var mode: ConnectionMode?
    private var generation: UInt64 = 0
    private var stopped = false
    private var reconnectTask: Task<Void, Never>?
    private var backoffSeconds: TimeInterval = 1
    private var candidateIndex = 0
    private var candidates: [String] = []
    private var phase: SocketPhase = .idle

    private var activeServerId = ""
    private var activeHostname = ""
    private var activeHostTried = ""
    private var activeNonce = ""
    private var activeConfirmCode: String?
    private var activePort = CometProtocol.defaultPort
    private var activeFallbackHost: String?
    private var activeFallbackIP: String?
    private var pendingPairedMac: PairedMac?

    private enum SocketPhase {
        case idle
        case awaitingChallenge
        case awaitingPairPending
        case awaitingPairReady
        case awaitingAuthReady
        case awaitingWelcome
        case live
    }

    public init(credentials: CredentialStoring, onEvent: @escaping @Sendable (ConnectionEvent) -> Void) {
        self.credentials = credentials
        self.onEvent = onEvent
    }

    public static func discoverLocalSockets() -> [LocalSocketCandidate] {
        var found: [LocalSocketCandidate] = []
        var seen = Set<String>()
        let fm = FileManager.default

        func appendIfExists(_ label: String, _ path: String?) {
            guard let path, !path.isEmpty, seen.insert(path).inserted, fm.fileExists(atPath: path) else { return }
            found.append(LocalSocketCandidate(label: label, path: path))
        }

        appendIfExists("COMET_SOCKET", ProcessInfo.processInfo.environment["COMET_SOCKET"])
        let home = realUserHome()
        appendIfExists("Comet App Core", "\(home)/.comet/run/core.sock")
        appendIfExists("Comet Dev Core", "\(home)/.comet/native/run/core.sock")

        if let tmpEntries = try? fm.contentsOfDirectory(atPath: "/tmp") {
            for entry in tmpEntries where entry.hasPrefix("cs-") {
                appendIfExists("Running Comet Core", "/tmp/\(entry)/core.sock")
            }
        }
        return found
    }

    public static func discoverLocalCoreSocket() -> String? {
        discoverLocalSockets().first?.path
    }

    private static func realUserHome() -> String {
        if let home = ProcessInfo.processInfo.environment["HOME"], !home.isEmpty {
            return home
        }
        return NSHomeDirectory()
    }

    public func connect(mode: ConnectionMode) {
        reconnectTask?.cancel()
        reconnectTask = nil
        stopped = false
        self.mode = mode
        backoffSeconds = 1
        candidateIndex = 0

        switch mode {
        case .auth(let mac):
            candidates = uniqueNonEmpty([mac.host, mac.ip])
            activePort = mac.port
            activeFallbackHost = mac.host
            activeFallbackIP = mac.ip
            pendingPairedMac = mac
        case .pair(let host, let ip, let port, _, _):
            candidates = uniqueNonEmpty([host, ip])
            activePort = port
            activeFallbackHost = host
            activeFallbackIP = ip
            pendingPairedMac = nil
        case .localUnix(let path):
            candidates = [path]
            activePort = 0
            activeFallbackHost = path
            activeFallbackIP = nil
            pendingPairedMac = PairedMac(
                deviceId: "local",
                deviceName: "Local Dev",
                hostname: "Local Mac",
                host: path,
                ip: nil,
                port: 0,
                serverId: "local"
            )
        }
        dialCurrentCandidate()
    }

    public func reconnectNow() {
        guard let mode else { return }
        reconnectTask?.cancel()
        reconnectTask = nil
        stopped = false
        backoffSeconds = 1
        candidateIndex = 0
        switch mode {
        case .auth(let mac):
            candidates = uniqueNonEmpty([mac.host, mac.ip])
        case .pair(let host, let ip, _, _, _):
            candidates = uniqueNonEmpty([host, ip])
        case .localUnix(let path):
            candidates = [path]
        }
        dialCurrentCandidate()
    }

    public func disconnect() {
        stopped = true
        generation &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        teardownSocket()
    }

    public func send(_ text: String) {
        guard phase == .live, let connection else { return }
        sendRaw(text, on: connection)
    }

    private func dialCurrentCandidate() {
        guard !stopped, !candidates.isEmpty else {
            emit(.disconnected(reason: "No Mac address configured.", revoked: false))
            return
        }
        teardownSocket()
        generation &+= 1
        let gen = generation
        let target = candidates[candidateIndex % candidates.count]
        activeHostTried = target
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        wsOptions.maximumMessageSize = 24 * 1024 * 1024

        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)

        if case .localUnix(let path) = mode {
            phase = .awaitingWelcome
            emit(.connecting(host: path))
            Task { [weak self] in
                guard let self else { return }
                do {
                    let relay = try LocalUnixRelay(unixPath: path)
                    _ = try await relay.start()
                    await self.startUnixRelayedConnection(relay: relay, gen: gen, params: params)
                } catch {
                    await self.failUnixRelay(error: error, gen: gen)
                }
            }
            return
        }

        phase = .awaitingChallenge
        emit(.connecting(host: target))

        let formattedHost = target.contains(":") && !target.hasPrefix("[") ? "[\(target)]" : target
        guard let wsURL = URL(string: "ws://\(formattedHost):\(activePort)/") else {
            emit(.disconnected(reason: "Invalid Mac address \(target):\(activePort).", revoked: false))
            return
        }
        let endpoint = NWEndpoint.url(wsURL)
        let conn = NWConnection(to: endpoint, using: params)
        startSocket(conn, gen: gen)
    }

    private func startUnixRelayedConnection(relay: LocalUnixRelay, gen: UInt64, params: NWParameters) {
        guard gen == generation, !stopped,
              let wsURL = URL(string: "ws://127.0.0.1:\(relay.port)/")
        else {
            relay.stop()
            return
        }
        unixRelay = relay
        let conn = NWConnection(to: .url(wsURL), using: params)
        startSocket(conn, gen: gen)
    }

    private func failUnixRelay(error: Error, gen: UInt64) {
        guard gen == generation, !stopped else { return }
        handleDrop(reason: error.localizedDescription, closeCode: nil)
    }

    private func startSocket(_ conn: NWConnection, gen: UInt64) {
        self.connection = conn
        conn.stateUpdateHandler = { [weak self] state in
            Task { await self?.handleStateChange(state, gen: gen) }
        }
        conn.start(queue: DispatchQueue(label: "dev.comet.ios.ws.\(gen)"))
        receiveNext(on: conn, gen: gen)
    }

    private func teardownSocket() {
        let old = connection
        connection = nil
        unixRelay?.stop()
        unixRelay = nil
        phase = .idle
        old?.stateUpdateHandler = nil
        old?.cancel()
    }

    private func handleStateChange(_ state: NWConnection.State, gen: UInt64) {
        guard gen == generation, !stopped else { return }
        switch state {
        case .ready:
            if case .localUnix = mode, phase == .awaitingWelcome, let conn = connection {
                do {
                    sendRaw(try OutboundMessage.hello(), on: conn)
                } catch {
                    handleDrop(reason: error.localizedDescription, closeCode: nil)
                }
            }
        case .failed(let error):
            handleDrop(reason: friendlyNetworkReason(error), closeCode: nil)
        case .waiting(let error):
            let reason = friendlyNetworkReason(error)
            if case .auth = mode {
                emit(.reconnecting(reason: reason))
            } else if case .localUnix = mode {
                emit(.reconnecting(reason: reason))
            }
        case .cancelled:
            break
        default:
            break
        }
    }

    private func receiveNext(on conn: NWConnection, gen: UInt64) {
        conn.receiveMessage { [weak self] data, context, _, error in
            Task {
                await self?.handleReceive(data: data, context: context, error: error, conn: conn, gen: gen)
            }
        }
    }

    private func handleReceive(
        data: Data?,
        context: NWConnection.ContentContext?,
        error: NWError?,
        conn: NWConnection,
        gen: UInt64
    ) {
        guard gen == generation, !stopped else { return }

        if let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata,
           metadata.opcode == .close
        {
            let code = extractCloseCode(metadata.closeCode)
            let reason = data.flatMap { String(data: $0, encoding: .utf8) }
            handleDrop(reason: reason?.isEmpty == false ? reason! : closeReason(for: code), closeCode: code)
            return
        }

        if let error {
            handleDrop(reason: friendlyNetworkReason(error), closeCode: nil)
            return
        }

        if let data, !data.isEmpty,
           let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata,
           metadata.opcode == .text
        {
            handleTextFrame(data, conn: conn, gen: gen)
        }

        if gen == generation && !stopped && connection != nil {
            receiveNext(on: conn, gen: gen)
        }
    }

    private func handleTextFrame(_ data: Data, conn: NWConnection, gen: UInt64) {
        guard let message = try? decoder.decode(IncomingMessage.self, from: data) else {
            return
        }

        switch (phase, message) {
        case (.awaitingChallenge, .remoteChallenge(let nonce, let serverId, let hostname)):
            handleChallenge(nonce: nonce, serverId: serverId, hostname: hostname, on: conn)

        case (.awaitingPairPending, .remotePairPending(let serverConfirm, let expiresAtMs)):
            if let localConfirm = activeConfirmCode, localConfirm != serverConfirm {
                stopped = true
                teardownSocket()
                emit(.disconnected(reason: "Confirmation code mismatch.", revoked: true))
                return
            }
            phase = .awaitingPairReady
            let expiry = Date(timeIntervalSince1970: expiresAtMs / 1000)
            emit(.pairingPending(confirmCode: serverConfirm, hostname: activeHostname, expiresAt: expiry))

        case (.awaitingPairReady, .remoteReady(let deviceId, let deviceName)),
             (.awaitingAuthReady, .remoteReady(let deviceId, let deviceName)):
            let mac = PairedMac(
                deviceId: deviceId,
                deviceName: deviceName,
                hostname: activeHostname,
                host: activeFallbackHost,
                ip: activeFallbackIP,
                port: activePort,
                serverId: activeServerId
            )
            credentials.savePairedMac(mac)
            pendingPairedMac = mac
            mode = .auth(mac)
            phase = .awaitingWelcome
            do {
                sendRaw(try OutboundMessage.hello(), on: conn)
            } catch {
                handleDrop(reason: error.localizedDescription, closeCode: nil)
            }

        case (_, .remoteRejected(let reason)):
            stopped = true
            teardownSocket()
            emit(.disconnected(reason: reason, revoked: true))

        case (.awaitingWelcome, .welcome(let ok, _, let coreVersion, let hostname, _, let reason)):
            guard ok, let mac = pendingPairedMac else {
                stopped = true
                teardownSocket()
                emit(.disconnected(reason: reason ?? "Protocol version rejected by Mac.", revoked: true))
                return
            }
            let updated = PairedMac(
                deviceId: mac.deviceId,
                deviceName: mac.deviceName,
                hostname: hostname ?? mac.hostname,
                host: mac.host,
                ip: mac.ip,
                port: mac.port,
                serverId: mac.serverId
            )
            if case .localUnix = mode {
                // Keep real Tailscale pairing intact in CredentialStore.
            } else {
                credentials.savePairedMac(updated)
            }
            pendingPairedMac = updated
            phase = .live
            backoffSeconds = 1
            emit(.connected(mac: updated, coreVersion: coreVersion))

        case (.live, _):
            emit(.message(message))

        default:
            break
        }
    }

    private func handleChallenge(nonce: String, serverId: String, hostname: String, on conn: NWConnection) {
        activeServerId = serverId
        activeHostname = hostname
        activeNonce = nonce

        do {
            let keypair = try credentials.loadOrCreateKeypair()
            switch mode {
            case .pair(_, _, _, let pairingCode, let deviceName):
                activeConfirmCode = DeviceCrypto.deriveConfirmCode(
                    serverId: serverId,
                    nonce: nonce,
                    pairingCode: pairingCode,
                    publicKeyBase64: keypair.publicKeyBase64
                )
                let signature = try DeviceCrypto.signPairChallenge(
                    privateKey: keypair.privateKeyData,
                    serverId: serverId,
                    nonce: nonce,
                    code: pairingCode
                )
                phase = .awaitingPairPending
                let payload = try OutboundMessage.remotePair(
                    pairingCode: pairingCode,
                    name: deviceName,
                    publicKey: keypair.publicKeyBase64,
                    signature: signature
                )
                sendRaw(payload, on: conn)

            case .auth(let mac):
                let signature = try DeviceCrypto.signAuthChallenge(
                    privateKey: keypair.privateKeyData,
                    serverId: serverId,
                    nonce: nonce
                )
                phase = .awaitingAuthReady
                let payload = try OutboundMessage.remoteAuth(
                    deviceId: mac.deviceId,
                    publicKey: keypair.publicKeyBase64,
                    signature: signature
                )
                sendRaw(payload, on: conn)

            case .localUnix, nil:
                break
            }
        } catch {
            stopped = true
            teardownSocket()
            emit(.disconnected(reason: error.localizedDescription, revoked: false))
        }
    }

    private func handleDrop(reason: String, closeCode: UInt16?) {
        teardownSocket()
        guard !stopped else { return }

        if closeCode == CometProtocol.closeRejected ||
            closeCode == CometProtocol.closeAuthTimeout ||
            closeCode == CometProtocol.closePairTimeout ||
            closeCode == CometProtocol.closeRateLimited
        {
            stopped = true
            emit(.disconnected(reason: reason, revoked: closeCode == CometProtocol.closeRejected))
            return
        }

        if case .pair = mode {
            // Try fallback IP once before giving up during initial pairing.
            if candidateIndex + 1 < candidates.count {
                candidateIndex += 1
                dialCurrentCandidate()
                return
            }
            stopped = true
            emit(.disconnected(reason: reason, revoked: false))
            return
        }

        // Auth mode: cycle candidate (host -> IP) immediately on first miss, else exponential backoff.
        if candidates.count > 1 && candidateIndex + 1 < candidates.count {
            candidateIndex += 1
            dialCurrentCandidate()
            return
        }

        let wait = backoffSeconds
        backoffSeconds = min(backoffSeconds * 2, 15)
        let msg = closeCode == CometProtocol.closeCoreStopped ? "Comet paused on Mac. Reconnecting…" : reason
        emit(.reconnecting(reason: msg))

        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled else { return }
            await self?.retryFromReconnect()
        }
    }

    private func retryFromReconnect() {
        guard !stopped else { return }
        candidateIndex = 0
        dialCurrentCandidate()
    }

    private func sendRaw(_ text: String, on conn: NWConnection) {
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "comet-text", metadata: [meta])
        conn.send(content: Data(text.utf8), contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
    }

    private func emit(_ event: ConnectionEvent) {
        onEvent(event)
    }

    private func uniqueNonEmpty(_ values: [String?]) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for raw in values {
            guard let v = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty else { continue }
            if seen.insert(v).inserted { result.append(v) }
        }
        return result
    }

    private func extractCloseCode(_ code: NWProtocolWebSocket.CloseCode) -> UInt16? {
        switch code {
        case .protocolCode(let defined):
            return defined.rawValue
        case .applicationCode(let raw):
            return raw
        case .privateCode(let raw):
            return raw
        @unknown default:
            return nil
        }
    }

    private func closeReason(for code: UInt16?) -> String {
        switch code {
        case CometProtocol.closeCoreStopped: return "Comet stopped on the Mac."
        case CometProtocol.closeRejected: return "Access rejected or removed on the Mac."
        case CometProtocol.closeAuthTimeout: return "Authentication timed out."
        case CometProtocol.closePairTimeout: return "Pairing approval timed out."
        case CometProtocol.closeRateLimited: return "Too many attempts. Try again shortly."
        default: return "Connection closed."
        }
    }

    private func friendlyNetworkReason(_ error: NWError) -> String {
        switch error {
        case .dns:
            return "Can't resolve Mac on Tailscale. Check that Tailscale is on."
        case .posix(let code):
            if code == .ECONNREFUSED { return "Comet isn't listening on the Mac yet." }
            if code == .ENETUNREACH || code == .EHOSTUNREACH { return "Mac unreachable — check Tailscale on both devices." }
            if code == .ETIMEDOUT { return "Connection timed out — Mac may be asleep or offline." }
            return error.localizedDescription
        default:
            return error.localizedDescription
        }
    }
}
