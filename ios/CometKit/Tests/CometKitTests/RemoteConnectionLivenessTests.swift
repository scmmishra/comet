import Foundation
import Network
import Synchronization
import Testing
@testable import CometKit

// A core that takes any device's auth and pairing. It answers pings only when asked to.
private final class FakeCore: Sendable {
    static let pairingCode = "AB23-CD45"
    let listener: NWListener
    let port: Int
    private let queue = DispatchQueue(label: "test.liveness.server")
    private let connections = Connections()
    private let frames = Frames()
    private let closed = Counter()

    // What the app sent after its hello.
    var received: [Frames.Frame] { frames.value }
    var connectionCount: Int { connections.count }
    var closedCount: Int { closed.value }

    // Resets every socket, as when the core dies.
    func drop() { connections.drop() }

    init(answersPings: Bool = true, ignoresFirst: Bool = false, features: [String] = ["thread-load"], dropsFirstHello: Bool = false, declinesPairing: Bool = false) async throws {
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = answersPings
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        listener = try NWListener(using: params, on: .any)
        let queue = queue, connections = connections, frames = frames, closed = closed
        listener.newConnectionHandler = { conn in
            connections.add(conn)
            // As an address that does not answer, since no challenge comes.
            if ignoresFirst, connections.count == 1 { return conn.start(queue: queue) }
            @Sendable func send(_ json: [String: Any]) {
                let meta = NWProtocolWebSocket.Metadata(opcode: .text)
                let context = NWConnection.ContentContext(identifier: "srv", metadata: [meta])
                conn.send(content: try! JSONSerialization.data(withJSONObject: json), contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
            }
            @Sendable func read() {
                conn.receiveMessage { data, context, _, error in
                    let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
                    guard error == nil, metadata?.opcode != .close else { return closed.add() }
                    let message = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                    switch message?["type"] as? String {
                    case "remote.pair" where declinesPairing: send(["type": "remote.rejected", "reason": "Wrong code"])
                    case "remote.pair":
                        let confirm = DeviceCrypto.deriveConfirmCode(serverId: "srv", nonce: "bm9uY2U=", pairingCode: FakeCore.pairingCode, publicKeyBase64: message?["publicKey"] as! String)
                        send(["type": "remote.pair.pending", "confirmCode": confirm, "expiresAt": 9_999_999_999_000.0])
                        send(["type": "remote.ready", "deviceId": "dev", "deviceName": "iPhone"])
                    case "remote.auth": send(["type": "remote.ready", "deviceId": "dev", "deviceName": "iPhone"])
                    case "hello" where dropsFirstHello && connections.count == 1: return conn.cancel()
                    case "hello": send(["type": "welcome", "ok": true, "protocol": 1, "coreVersion": "test", "features": features])
                    default: if let data { frames.add(.init(binary: metadata?.opcode == .binary, data: data)) }
                    }
                    read()
                }
            }
            conn.stateUpdateHandler = { state in
                if case .ready = state {
                    send(["type": "remote.challenge", "nonce": "bm9uY2U=", "serverId": "srv", "hostname": "Mac"])
                    read()
                }
            }
            conn.start(queue: queue)
        }
        let listener = listener
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let started = Mutex(false)
            listener.stateUpdateHandler = { state in
                guard case .ready = state, !started.withLock({ let was = $0; $0 = true; return was }) else { return }
                continuation.resume()
            }
            listener.start(queue: queue)
        }
        port = Int(listener.port!.rawValue)
    }

    deinit { listener.cancel() }
}

private final class Counter: Sendable {
    private let count = Mutex(0)
    var value: Int { count.withLock { $0 } }
    func add() { count.withLock { $0 += 1 } }
}

private final class Connections: Sendable {
    private let list = Mutex<[NWConnection]>([])
    var count: Int { list.withLock { $0.count } }
    func add(_ connection: NWConnection) { list.withLock { $0.append(connection) } }
    func drop() { for connection in list.withLock({ $0 }) { connection.forceCancel() } }
}

private final class Frames: Sendable {
    struct Frame: Sendable {
        let binary: Bool
        let data: Data
    }

    private let list = Mutex<[Frame]>([])
    var value: [Frame] { list.withLock { $0 } }
    func add(_ frame: Frame) { list.withLock { $0.append(frame) } }
}

private final class Events: Sendable {
    private let list = Mutex<[ConnectionEvent]>([])
    func add(_ event: ConnectionEvent) { list.withLock { $0.append(event) } }
    var dialled: [String] {
        list.withLock { $0.compactMap { if case .connecting(let host) = $0 { host } else { nil } } }
    }
    var reconnecting: Int {
        list.withLock { $0.count { if case .reconnecting = $0 { true } else { false } } }
    }
    var failed: [String] {
        list.withLock { $0.compactMap { if case .disconnected(let reason, _) = $0 { reason } else { nil } } }
    }
    var connected: [Set<String>] {
        list.withLock { $0.compactMap { if case .connected(_, _, _, let features, _) = $0 { features } else { nil } } }
    }
    var newlyPaired: [Bool] {
        list.withLock { $0.compactMap { if case .connected(_, _, _, _, let newly) = $0 { newly } else { nil } } }
    }
}

struct RemoteConnectionLivenessTests {
    private func connect(to core: FakeCore, events: Events) async throws -> RemoteConnection {
        let credentials = InMemoryCredentialStore()
        let client = RemoteConnection(credentials: credentials) { events.add($0) }
        let mac = PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: core.port, serverId: "srv")
        await client.connect(mode: .auth(mac))
        try await until { events.connected.count == 1 }
        return client
    }

    @MainActor private func until(_ condition: @MainActor () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition() {
            guard ContinuousClock.now < deadline else { throw CancellationError() }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    @Test func `a socket that answers the ping stays, and the welcome's features reach the app`() async throws {
        let core = try await FakeCore(answersPings: true)
        let events = Events()
        let client = try await connect(to: core, events: events)
        #expect(events.connected == [[CometProtocol.threadLoad]])
        await client.checkAlive(within: .milliseconds(500))
        try await Task.sleep(for: .milliseconds(200))
        #expect(core.connectionCount == 1)
        #expect(events.connected.count == 1)
        await client.disconnect()
    }

    @Test func `bytes go out as a binary frame, in order with the texts around them`() async throws {
        let core = try await FakeCore(answersPings: true)
        let client = try await connect(to: core, events: Events())
        await client.send(#"{"type":"first"}"#)
        #expect(await client.send(Data([2, 1, 0x61, 3])))
        await client.send(#"{"type":"last"}"#)
        try await until { core.received.count == 3 }
        #expect(core.received.map(\.binary) == [false, true, false])
        #expect(core.received[1].data == Data([2, 1, 0x61, 3]))
        await client.disconnect()
    }

    @Test func `a socket that does not answer the ping connects again`() async throws {
        let core = try await FakeCore(answersPings: false)
        let events = Events()
        let client = try await connect(to: core, events: events)
        await client.checkAlive(within: .milliseconds(300))
        try await until { events.connected.count == 2 }
        #expect(core.connectionCount == 2)
        await client.disconnect()
    }

    @Test func `only the first connection after a pairing is newly paired, also if the socket dropped before the welcome`() async throws {
        for drops in [false, true] {
            let core = try await FakeCore(dropsFirstHello: drops)
            let events = Events()
            let client = RemoteConnection(credentials: InMemoryCredentialStore()) { events.add($0) }
            await client.connect(mode: .pair(host: nil, ip: "127.0.0.1", port: core.port, pairingCode: FakeCore.pairingCode, deviceName: "iPhone"))
            try await until { events.newlyPaired.count == 1 }
            await client.reconnectNow()
            try await until { events.newlyPaired.count == 2 }
            #expect(events.newlyPaired == [true, false])
            await client.disconnect()
        }
    }

    @Test @MainActor func `unpair turns push off before it closes the socket, and leaves the next pairing alone`() async throws {
        let core = try await FakeCore(features: [CometProtocol.push]), next = try await FakeCore(features: [])
        let mac = PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: core.port, serverId: "srv")
        let store = CometStore(credentials: InMemoryCredentialStore(pairedMac: mac), defaults: try #require(UserDefaults(suiteName: "push-\(UUID().uuidString)")))
        store.startIfPaired()
        try await until { store.connectionState.isConnected && !core.received.isEmpty }
        let before = core.received.count
        store.unpair()
        #expect(store.connectionState == .unpaired)
        var form = ManualPairing(deviceName: "iPhone")
        form.host = "127.0.0.1"
        form.code = FakeCore.pairingCode
        form.port = String(next.port)
        store.pairManual(form)
        try await until { core.closedCount == 1 && store.connectionState.isConnected }
        #expect(core.received.dropFirst(before).map { String(decoding: $0.data, as: UTF8.self) } == [#"{"type":"push.register"}"#])
        #expect(store.connectionState.pairedMac?.port == next.port)
        #expect(next.closedCount == 0)
        store.cancelPairing()
    }

    @MainActor private func pushStore(pairedWith core: FakeCore) throws -> (CometStore, PairedMac) {
        let mac = PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: core.port, serverId: "srv")
        let store = CometStore(credentials: InMemoryCredentialStore(pairedMac: mac), defaults: try #require(UserDefaults(suiteName: "push-\(UUID().uuidString)")))
        store.notificationsOn = true
        store.setPushDevice(token: "ab12", phone: true)
        return (store, mac)
    }

    // Whether each registration the Mac got is on.
    private func registrations(_ core: FakeCore) -> [Bool] {
        core.received.compactMap { try? JSONSerialization.jsonObject(with: $0.data) as? [String: Any] }
            .filter { $0["type"] as? String == "push.register" }
            .map { $0["push"] != nil }
    }

    // No Mac listens on port 1, so a pairing there fails.
    @MainActor private func pair(_ store: CometStore, port: Int = 1) {
        var form = ManualPairing(deviceName: "iPhone")
        form.host = "127.0.0.1"
        form.code = FakeCore.pairingCode
        form.port = String(port)
        store.pairManual(form)
    }

    @Test(arguments: [false, true]) @MainActor func `a new pairing turns push off on the old Mac, and a cancelled one goes back and registers again`(link: Bool) async throws {
        let core = try await FakeCore(features: [CometProtocol.push])
        let (store, mac) = try pushStore(pairedWith: core)
        store.startIfPaired()
        try await until { registrations(core) == [true] }

        if link {
            store.pair(uri: "comet://pair?host=127.0.0.1&port=1&code=\(FakeCore.pairingCode)", deviceName: "iPhone")
        } else {
            pair(store)
        }
        try await until { core.closedCount == 1 }
        #expect(registrations(core) == [true, false])

        store.cancelPairing()
        try await until { registrations(core).count == 3 }
        #expect(registrations(core) == [true, false, true])
        #expect(store.connectionState == .connected(mac))
        store.cancelPairing()
        #expect(store.connectionState == .disconnected(mac, reason: "Disconnected"))
    }

    @Test @MainActor func `a declined pairing keeps the old Mac, and goes back to it once its failure is closed`() async throws {
        let core = try await FakeCore(features: [CometProtocol.push]), other = try await FakeCore(declinesPairing: true)
        let (store, mac) = try pushStore(pairedWith: core)
        store.startIfPaired()
        try await until { registrations(core) == [true] }
        pair(store, port: other.port)
        try await until { store.connectionState == .pairingFailed(reason: "Wrong code") }
        #expect(store.credentials.loadPairedMac() == mac)
        store.cancelPairing()
        try await until { registrations(core) == [true, false, true] }
        #expect(store.connectionState == .connected(mac))
        store.cancelPairing()
    }

    @Test @MainActor func `a completed pairing does not go back to the old Mac`() async throws {
        let core = try await FakeCore(features: [CometProtocol.push]), next = try await FakeCore(features: [CometProtocol.push])
        let (store, _) = try pushStore(pairedWith: core)
        store.startIfPaired()
        try await until { registrations(core) == [true] }
        pair(store, port: next.port)
        try await until { registrations(next) == [true] }
        store.cancelPairing()
        try await until { next.closedCount == 1 }
        try await Task.sleep(for: .milliseconds(300))
        #expect(core.connectionCount == 1)
        #expect(next.connectionCount == 1)
        #expect(!store.connectionState.isConnected)
    }

    @Test @MainActor func `a pairing started while disconnected stays disconnected when cancelled`() async throws {
        let core = try await FakeCore(features: [CometProtocol.push])
        let (store, mac) = try pushStore(pairedWith: core)
        store.startIfPaired()
        try await until { registrations(core) == [true] }
        store.cancelPairing()
        try await until { core.closedCount == 1 }
        pair(store)
        store.cancelPairing()
        try await Task.sleep(for: .milliseconds(300))
        #expect(store.connectionState == .disconnected(mac, reason: "Disconnected"))
        #expect(core.connectionCount == 1)
    }
}

struct RemoteConnectionAddressTests {
    // Longer than a DNS label may be, so the system refuses it as a DNS error and asks no server.
    private static let noSuchName = String(repeating: "a", count: 64) + ".invalid"

    // Not on the main actor, which the other tests can keep busy for longer than this waits.
    private func until(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition() {
            guard ContinuousClock.now < deadline else { throw CancellationError() }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    private func client(over interface: NWInterface.InterfaceType = .loopback, events: Events) -> RemoteConnection {
        RemoteConnection(credentials: InMemoryCredentialStore(), interface: interface) { events.add($0) }
    }

    private func paired(ip: String?, port: Int) -> ConnectionMode {
        .auth(PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: Self.noSuchName, ip: ip, port: port, serverId: "srv"))
    }

    private func pairing(ip: String?, port: Int) -> ConnectionMode {
        .pair(host: Self.noSuchName, ip: ip, port: port, pairingCode: "AB23-CD45", deviceName: "iPhone")
    }

    @Test func `a paired phone that cannot resolve the name connects over the IP`() async throws {
        let core = try await FakeCore(answersPings: true), events = Events(), client = client(events: events)
        await client.connect(mode: paired(ip: "127.0.0.1", port: core.port))
        try await until { events.connected.count == 1 }
        #expect(events.dialled == [Self.noSuchName, "127.0.0.1"])
        #expect(events.reconnecting == 0)
        await client.disconnect()
    }

    @Test func `pairing goes on to the IP when the name does not resolve`() async throws {
        let core = try await FakeCore(answersPings: true), events = Events(), client = client(events: events)
        await client.connect(mode: pairing(ip: "127.0.0.1", port: core.port))
        try await until { core.connectionCount == 1 }
        #expect(events.dialled == [Self.noSuchName, "127.0.0.1"])
        await client.disconnect()
    }

    @Test func `pairing with only a name that does not resolve ends with an error`() async throws {
        let events = Events(), client = client(events: events)
        await client.connect(mode: pairing(ip: nil, port: 9))
        try await until { !events.failed.isEmpty }
        #expect(events.failed == ["Can't resolve Mac on Tailscale. Check that Tailscale is on."])
        await client.disconnect()
    }

    @Test func `a paired phone with only a name that does not resolve waits longer before each try`() async throws {
        let events = Events(), client = client(events: events), start = ContinuousClock.now
        await client.connect(mode: paired(ip: nil, port: 9))
        try await until { events.dialled.count == 3 }
        #expect(ContinuousClock.now - start >= .seconds(3))
        await client.disconnect()
    }

    // No Mac has a cellular interface, so this phone has no network. The system still calls the name a DNS error.
    @Test func `with no network the phone waits for one, and dials nothing more`() async throws {
        let events = Events(), client = client(over: .cellular, events: events)
        await client.connect(mode: paired(ip: "127.0.0.1", port: 9))
        try await until { events.reconnecting >= 2 }
        try await Task.sleep(for: .milliseconds(1500))
        #expect(events.dialled == [Self.noSuchName])
        await client.disconnect()
    }

    // The system does not always tell the open receive about a refused dial. Here it never does, since the core took the
    // socket and says nothing, so only the state can end the dial.
    @Test func `a dial that only its state calls refused is tried again, once`() async throws {
        let core = try await FakeCore(ignoresFirst: true), events = Events(), client = client(events: events)
        await client.connect(mode: .auth(PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: core.port, serverId: "srv")))
        try await until { core.connectionCount == 1 }
        let dial = try #require(await client.connection), generation = await client.generation
        await client.handleStateChange(.waiting(.posix(.ECONNREFUSED)), conn: dial, gen: generation)
        await client.handleStateChange(.waiting(.posix(.ECONNREFUSED)), conn: dial, gen: generation)
        try await until { events.connected.count == 1 }
        #expect(events.dialled.count == 2)
        #expect(events.reconnecting == 1)
        await client.disconnect()
    }

    @Test func `a pairing tries each address that refuses it, and ends with an error`() async throws {
        let events = Events(), client = client(events: events)
        await client.connect(mode: .pair(host: "::1", ip: "127.0.0.1", port: 1, pairingCode: "AB23-CD45", deviceName: "iPhone"))
        try await until { !events.failed.isEmpty }
        #expect(events.dialled == ["::1", "127.0.0.1"])
        #expect(events.failed.count == 1)
        await client.disconnect()
    }

    @Test func `coming to the front ends the wait before the next try`() async throws {
        let events = Events(), client = client(events: events)
        await client.connect(mode: paired(ip: nil, port: 9))
        try await until { events.reconnecting == 1 }
        await client.redialIfStuck(for: .zero)
        #expect(events.dialled.count == 2)
        await client.disconnect()
        await client.redialIfStuck(for: .zero)
        #expect(events.dialled.count == 2, "a connection the app closed stays closed")
    }

    @Test func `coming to the front keeps a dial that has just begun, and a live connection`() async throws {
        let core = try await FakeCore(answersPings: true), events = Events(), client = client(events: events)
        await client.connect(mode: .auth(PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: core.port, serverId: "srv")))
        await client.redialIfStuck()
        try await until { events.connected.count == 1 }
        await client.redialIfStuck(for: .zero)
        #expect(events.dialled.count == 1)
        await client.disconnect()
    }

    @MainActor
    @Test(.timeLimit(.minutes(1))) func `an app whose first dial gets no answer dials again as it comes to the front`() async throws {
        let core = try await FakeCore(answersPings: true, ignoresFirst: true), credentials = InMemoryCredentialStore()
        credentials.savePairedMac(PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: core.port, serverId: "srv"))
        let store = CometStore(credentials: credentials)
        store.startIfPaired()
        while core.connectionCount == 0 { try await Task.sleep(for: .milliseconds(20)) }
        // By now the dial has begun, however busy the other tests keep the machine. It must be over a second old.
        try await Task.sleep(for: .milliseconds(1200))
        guard case .connectingToMac = store.connectionState else { Issue.record("The store is \(store.connectionState)"); return }
        store.handleForeground()
        while !store.connectionState.isConnected { try await Task.sleep(for: .milliseconds(20)) }
        #expect(core.connectionCount == 2)
    }

    @Test func `a lost socket counts as one drop`() async throws {
        let core = try await FakeCore(answersPings: true), events = Events(), client = client(events: events)
        await client.connect(mode: .auth(PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: core.port, serverId: "srv")))
        try await until { events.connected.count == 1 }
        core.drop()
        try await until { events.connected.count == 2 }
        #expect(events.reconnecting == 1)
        await client.disconnect()
    }
}
