import Foundation
import Network
import Synchronization
import Testing
@testable import CometKit

// A core that takes any device's auth. It answers pings only when asked to.
private final class FakeCore: Sendable {
    let listener: NWListener
    let port: Int
    private let queue = DispatchQueue(label: "test.liveness.server")
    private let connections = Counter()
    private let frames = Frames()

    // What the app sent after its hello.
    var received: [Frames.Frame] { frames.value }
    var connectionCount: Int { connections.value }

    init(answersPings: Bool) async throws {
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = answersPings
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        listener = try NWListener(using: params, on: .any)
        let queue = queue, connections = connections, frames = frames
        listener.newConnectionHandler = { conn in
            connections.add()
            @Sendable func send(_ json: [String: Any]) {
                let meta = NWProtocolWebSocket.Metadata(opcode: .text)
                let context = NWConnection.ContentContext(identifier: "srv", metadata: [meta])
                conn.send(content: try! JSONSerialization.data(withJSONObject: json), contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
            }
            @Sendable func read() {
                conn.receiveMessage { data, context, _, error in
                    guard error == nil else { return }
                    let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
                    switch data.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })?["type"] as? String {
                    case "remote.auth": send(["type": "remote.ready", "deviceId": "dev", "deviceName": "iPhone"])
                    case "hello": send(["type": "welcome", "ok": true, "protocol": 1, "coreVersion": "test", "features": ["thread-load"]])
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
    var connected: [Set<String>] {
        list.withLock { $0.compactMap { if case .connected(_, _, _, let features) = $0 { features } else { nil } } }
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

    private func until(_ condition: () -> Bool) async throws {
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
}
