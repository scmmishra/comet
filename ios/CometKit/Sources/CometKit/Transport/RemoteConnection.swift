import Foundation
import Network
import os
import Synchronization

public enum ConnectionEvent: Sendable {
    case connecting(host: String)
    case pairingPending(confirmCode: String, hostname: String, expiresAt: Date)
    case connected(mac: PairedMac, coreVersion: String, home: String?, features: Set<String> = [], newlyPaired: Bool = false)
    case message(IncomingMessage)
    case unreadable(UnreadableFrame)
    case reconnecting(reason: String)
    case disconnected(reason: String, revoked: Bool)
}

public enum ConnectionMode: Sendable {
    case auth(PairedMac)
    case pair(host: String?, ip: String?, port: Int, pairingCode: String, deviceName: String)
}

public final actor RemoteConnection {
    static let maxFrameBytes = 24 * 1024 * 1024
    // Network.framework closes the socket on a frame over its own limit, and the core sends the same frame again on
    // reconnect. So its limit sits far above the app's, matching the core's limit for the Mac app, and the app checks
    // the app's limit itself and keeps the connection.
    private static let socketFrameBytes = 256 * 1024 * 1024
    private static let longestBackoffSeconds: TimeInterval = 3
    private static let log = Logger(subsystem: "dev.comet.ios", category: "connection")

    private let credentials: CredentialStoring
    private let onEvent: @Sendable (ConnectionEvent) -> Void
    private let interface: NWInterface.InterfaceType?
    private let decoder = JSONDecoder()

    private(set) var connection: NWConnection?
    private var mode: ConnectionMode?
    private(set) var generation: UInt64 = 0
    private var stopped = false
    private var reconnectTask: Task<Void, Never>?
    private var dialledAt: ContinuousClock.Instant?
    private var backoffSeconds: TimeInterval = 1
    private var candidateIndex = 0
    private var candidates: [String] = []
    private var phase: SocketPhase = .idle
    private var aliveProbe: Task<Bool, Never>?
    private var sendTail: Task<Void, Never>?

    private var activeServerId = ""
    private var activeHostname = ""
    private var activeHostTried = ""
    private var activeNonce = ""
    private var activeConfirmCode: String?
    private var activePort = CometProtocol.defaultPort
    private var activeFallbackHost: String?
    private var activeFallbackIP: String?
    private var pendingPairedMac: PairedMac?
    // The Mac approved a pairing that no `connected` event has told of yet. A socket that drops in between keeps it.
    private var newlyPaired = false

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
        self.init(credentials: credentials, interface: nil, onEvent: onEvent)
    }

    // Tests name an interface, so they need no network and can have none.
    init(credentials: CredentialStoring, interface: NWInterface.InterfaceType?, onEvent: @escaping @Sendable (ConnectionEvent) -> Void) {
        self.credentials = credentials
        self.interface = interface
        self.onEvent = onEvent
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
        }
        dialCurrentCandidate()
    }

    // The user may have left the app to turn Tailscale on, so an address that failed or does not answer is tried again at
    // once. At a start the app comes to the front just as it dials, and that dial goes on.
    public func redialIfStuck(for age: Duration = .seconds(1)) {
        guard !stopped, phase != .live, let dialledAt, ContinuousClock.now - dialledAt >= age else { return }
        reconnectNow()
    }

    public func disconnect() {
        stopped = true
        generation &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        teardownSocket()
    }

    @discardableResult
    public func send(_ text: String) async -> Bool { await send(Data(text.utf8), as: .text) }

    @discardableResult
    public func send(_ bytes: Data) async -> Bool { await send(bytes, as: .binary) }

    // True once the socket took the frame. Frames go out in the order of the calls, and one meant for a socket that has
    // gone never goes out on the next.
    private func send(_ content: Data, as opcode: NWProtocolWebSocket.Opcode) async -> Bool {
        let previous = sendTail
        let gen = generation
        let task = Task {
            await previous?.value
            return await performSend(content, as: opcode, gen: gen)
        }
        sendTail = Task { _ = await task.value }
        return await task.value
    }

    private func performSend(_ content: Data, as opcode: NWProtocolWebSocket.Opcode, gen: UInt64) async -> Bool {
        if let aliveProbe, await !aliveProbe.value { return false }
        guard gen == generation, phase == .live, let conn = connection else { return false }
        let answer = FirstAnswer<NWError?>()
        let error = await withCheckedContinuation { continuation in
            answer.wait(continuation)
            sendRaw(content, as: opcode, on: conn) { answer.give($0) }
        }
        guard let error else { return true }
        if connection === conn { handleDrop(reason: friendlyNetworkReason(error), closeCode: nil) }
        return false
    }

    // A socket can die while the app is suspended and report nothing until the app writes to it. The core answers a
    // WebSocket ping, so a ping with no pong in time means the socket is gone.
    public func checkAlive(within timeout: Duration = .seconds(3)) async {
        if let aliveProbe {
            _ = await aliveProbe.value
            return
        }
        guard phase == .live, let conn = connection else { return }
        let probe = Task {
            let answered = await Self.ping(conn, within: timeout)
            // Only `teardownSocket` cancels a probe, and by then `aliveProbe` may be the next socket's.
            guard !Task.isCancelled else { return false }
            aliveProbe = nil
            if !answered {
                Self.log.notice("The Mac did not answer a ping, so the app connects again")
                reconnectNow()
            }
            return answered
        }
        aliveProbe = probe
        _ = await probe.value
    }

    private static func ping(_ conn: NWConnection, within timeout: Duration) async -> Bool {
        let answer = FirstAnswer<Bool>()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                answer.wait(continuation)
                // A cancel before `wait` found no one to answer.
                if Task.isCancelled { answer.give(false) }
                let meta = NWProtocolWebSocket.Metadata(opcode: .ping)
                meta.setPongHandler(.global()) { error in answer.give(error == nil) }
                let context = NWConnection.ContentContext(identifier: "comet-ping", metadata: [meta])
                conn.send(content: Data(), contentContext: context, isComplete: true, completion: .contentProcessed { error in
                    if error != nil { answer.give(false) }
                })
                Task {
                    try? await Task.sleep(for: timeout)
                    answer.give(false)
                }
            }
        } onCancel: {
            answer.give(false)
        }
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
        dialledAt = .now
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        wsOptions.maximumMessageSize = Self.socketFrameBytes

        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        if let interface { params.requiredInterfaceType = interface }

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

    private func startSocket(_ conn: NWConnection, gen: UInt64) {
        self.connection = conn
        conn.stateUpdateHandler = { [weak self, weak conn] state in
            guard let conn else { return }
            Task { await self?.handleStateChange(state, conn: conn, gen: gen) }
        }
        conn.start(queue: DispatchQueue(label: "dev.comet.ios.ws.\(gen)"))
        receiveNext(on: conn, gen: gen)
    }

    private func teardownSocket() {
        let old = connection
        connection = nil
        phase = .idle
        aliveProbe?.cancel()
        aliveProbe = nil
        old?.stateUpdateHandler = nil
        old?.cancel()
    }

    func handleStateChange(_ state: NWConnection.State, conn: NWConnection, gen: UInt64) {
        // A dead socket also ends its open receive with an error, which must not count as a second drop.
        guard gen == generation, connection === conn, !stopped else { return }
        switch state {
        case .failed(let error):
            handleDrop(reason: friendlyNetworkReason(error), closeCode: nil)
        case .waiting(let error):
            let reason = friendlyNetworkReason(error)
            // Network.framework dials again only once the network changes, so with a network this address failed. The open
            // receive may not say so: it gets no error if the Mac refuses the dial too soon. With no network, the wait is
            // right.
            if conn.currentPath?.status == .satisfied {
                handleDrop(reason: reason, closeCode: nil)
                return
            }
            if case .auth = mode {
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
        // Closing a socket ends its open receive with an error, which must not count as a second drop.
        guard gen == generation, connection === conn, !stopped else { return }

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
        if data.count > Self.maxFrameBytes {
            unreadable(data, reason: .tooLarge(bytes: data.count))
            return
        }
        guard let message = try? decoder.decode(IncomingMessage.self, from: data) else {
            unreadable(data, reason: .malformed)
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
            if phase == .awaitingPairReady { newlyPaired = true }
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

        case (.awaitingWelcome, .welcome(let ok, _, let coreVersion, _, let home, let features, let reason)):
            guard ok, let mac = pendingPairedMac else {
                stopped = true
                teardownSocket()
                emit(.disconnected(reason: reason ?? "Protocol version rejected by Mac.", revoked: true))
                return
            }
            phase = .live
            backoffSeconds = 1
            emit(.connected(mac: mac, coreVersion: coreVersion, home: home, features: Set(features), newlyPaired: newlyPaired))
            newlyPaired = false

        case (.live, _):
            emit(.message(message))

        default:
            break
        }
    }

    private func unreadable(_ data: Data, reason: UnreadableFrame.Reason) {
        let frame = UnreadableFrame.peek(data, reason: reason)
        let why = if case .tooLarge = reason { "too large" } else { "malformed" }
        Self.log.error("Dropped a \(why, privacy: .public) frame: type \(frame.type ?? "unknown", privacy: .public), \(data.count) bytes")
        if phase == .live { emit(.unreadable(frame)) }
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

            case nil:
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
        backoffSeconds = min(backoffSeconds * 2, Self.longestBackoffSeconds)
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
        sendRaw(Data(text.utf8), as: .text, on: conn) { _ in }
    }

    private func sendRaw(_ content: Data, as opcode: NWProtocolWebSocket.Opcode, on conn: NWConnection, done: @escaping @Sendable (NWError?) -> Void) {
        let meta = NWProtocolWebSocket.Metadata(opcode: opcode)
        let context = NWConnection.ContentContext(identifier: "comet-frame", metadata: [meta])
        conn.send(content: content, contentContext: context, isComplete: true, completion: .contentProcessed(done))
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

// Several callbacks may answer one wait, as a pong, a failed send and a timeout do for a ping. Only the first counts.
private final class FirstAnswer<Value: Sendable>: Sendable {
    private let continuation = Mutex<CheckedContinuation<Value, Never>?>(nil)

    func wait(_ waiting: CheckedContinuation<Value, Never>) {
        continuation.withLock { $0 = waiting }
    }

    func give(_ value: Value) {
        continuation.withLock { $0.take() }?.resume(returning: value)
    }
}
