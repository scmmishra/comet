import CryptoKit
import Foundation
import Network
import Synchronization
import Testing
@testable import CometKit

private func deflatedFrame(_ json: Data, size: Int? = nil) -> Data {
    let size = UInt32(size ?? json.count)
    let deflated = try! (json as NSData).compressed(using: .zlib) as Data
    return Data([5]) + withUnsafeBytes(of: size.bigEndian) { Data($0) } + deflated
}

private func history(_ tabId: String, text: String) -> Data {
    Data(#"{"type":"session.history","tabId":"\#(tabId)","items":[{"type":"text","id":"x","text":"\#(text)","done":true}]}"#.utf8)
}

struct DeflatedFrameTests {
    @Test func `reads the bytes the core writes`() throws {
        // Made with the core's `encodeDeflatedFrame` and `Bun.deflateSync`.
        let frame = try #require(DeflatedFrame(Data(base64Encoded: "BQAAAEsVyEEOgDAIBMCvEM59gb8hda0mtiDgoTH+3TjHeTingRcemkcFF+6IkPaXnLYLtekaVQ3kaI4M2lw6VqpikTpA160p/H4=")!))
        #expect(frame.size == 75)
        #expect(frame.json() == .whole(Data(#"{"type":"notice","message":"alpha gyroscope regrets framed capstone quota"}"#.utf8)))
    }

    @Test func `takes no frame of another kind, such as a terminal's output`() {
        for kind in UInt8(1) ... 4 { #expect(DeflatedFrame(Data([kind, 1, 0x61, 0, 0, 0, 0])) == nil) }
        #expect(DeflatedFrame(Data()) == nil)
    }

    @Test func `tells a frame that was cut from one that is damaged or not of the size it says`() throws {
        let json = history("t1", text: String(repeating: "word ", count: 2000)), whole = deflatedFrame(json)
        #expect(try #require(DeflatedFrame(whole)).json() == .whole(json))
        for kept in [1, 5, 6, 40, whole.count / 2, whole.count - 1] { #expect(try #require(DeflatedFrame(Data(whole.prefix(kept)))).json() == .cut) }
        for damaged in [whole.prefix(5) + Data(repeating: 0xFF, count: 200), deflatedFrame(json, size: json.count - 1), deflatedFrame(json, size: json.count + 1)] {
            #expect(try #require(DeflatedFrame(damaged)).json() == .damaged)
        }
    }

    @Test func `inflates a page of several MB, and tells when it is cut`() throws {
        let json = history("t1", text: String((0 ..< 4_000_000).map { _ in "abcdefghij".randomElement()! })), whole = deflatedFrame(json)
        #expect(try #require(DeflatedFrame(whole)).json() == .whole(json))
        #expect(try #require(DeflatedFrame(whole.dropLast(1000))).json() == .cut)
    }

    @Test func `a bomb inflates no further than the size it says`() throws {
        let bomb = deflatedFrame(Data(count: 50_000_000), size: 1000)
        let frame = try #require(DeflatedFrame(bomb))
        #expect(frame.json() == .damaged)
        #expect(frame.head(512).count == 512)
    }
}

private final class Hellos: Sendable {
    private let list = Mutex<[Set<String>]>([])
    var features: [Set<String>] { list.withLock { $0 } }
    // Which hello this is, from 0.
    func add(_ features: [String]) -> Int { list.withLock { $0.append(Set(features)); return $0.count - 1 } }
}

// A core that sends each hello the next of `replies`, right after its welcome.
private final class FramesCore: Sendable {
    typealias Frame = (NWProtocolWebSocket.Opcode, Data)

    let port: Int
    private let listener: NWListener
    private let hellos = Hellos()
    var features: [Set<String>] { hellos.features }

    init(replies: @escaping @Sendable (Int) -> [Frame]) async throws {
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
        listener = try NWListener(using: params, on: .any)
        let queue = DispatchQueue(label: "test.deflated.server")
        let hellos = hellos, (ready, listening) = AsyncStream.makeStream(of: Void.self)
        listener.stateUpdateHandler = { if case .ready = $0 { listening.yield() } }
        listener.newConnectionHandler = { conn in
            @Sendable func send(_ opcode: NWProtocolWebSocket.Opcode, _ data: Data) {
                let context = NWConnection.ContentContext(identifier: "srv", metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
                conn.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
            }
            @Sendable func read() {
                conn.receiveMessage { data, _, _, _ in
                    guard let data, let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
                    if message["type"] as? String == "remote.auth" { send(.text, Data(#"{"type":"remote.ready","deviceId":"dev","deviceName":"iPhone"}"#.utf8)) }
                    if message["type"] as? String == "hello" {
                        let turn = hellos.add(message["features"] as? [String] ?? [])
                        send(.text, Data(#"{"type":"welcome","ok":true,"protocol":2,"coreVersion":"test","features":[]}"#.utf8))
                        for (opcode, data) in replies(turn) { send(opcode, data) }
                    }
                    read()
                }
            }
            conn.stateUpdateHandler = { state in
                guard case .ready = state else { return }
                send(.text, Data(#"{"type":"remote.challenge","nonce":"bm9uY2U=","serverId":"srv","hostname":"Mac"}"#.utf8))
                read()
            }
            conn.start(queue: queue)
        }
        listener.start(queue: queue)
        for await _ in ready { break }
        port = Int(listener.port!.rawValue)
    }

    deinit { listener.cancel() }
}

struct DeflatedConnectionTests {
    // What the app hears from its first connect until the notice "last".
    private func hears(from port: Int) async throws -> [String] {
        let (events, into) = AsyncStream.makeStream(of: ConnectionEvent.self)
        let client = RemoteConnection(credentials: InMemoryCredentialStore()) { into.yield($0) }
        await client.connect(mode: .auth(PairedMac(deviceId: "dev", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: port, serverId: "srv")))
        let timeout = Task { try await Task.sleep(for: .seconds(15)); into.finish() }
        var heard: [String] = []
        for await event in events {
            switch event {
            case .message(.notice("last")): into.finish()
            case .message(.notice(let text)): heard.append("notice \(text)")
            case .message(.sessionHistory(let tabId, _, _, _, _, _)): heard.append("history \(tabId)")
            case .unreadable(let frame): heard.append("unreadable \(frame.type ?? "") \(frame.tabId ?? "") \(frame.reason)")
            case .reconnecting: heard.append("reconnecting")
            default: break
            }
        }
        timeout.cancel()
        await client.disconnect()
        return heard
    }

    private static let last = (NWProtocolWebSocket.Opcode.text, Data(#"{"type":"notice","message":"last"}"#.utf8))

    @Test func `deflated and plain messages reach the app in the order they came, past a frame too large and a terminal's output`() async throws {
        let long = String(repeating: "word ", count: 100_000)
        let core = try await FramesCore { _ in [
            (.binary, deflatedFrame(history("t1", text: long))),
            (.text, Data(#"{"type":"notice","message":"one"}"#.utf8)),
            (.binary, Data([1, 1, 0x61, 0x62])),
            (.binary, deflatedFrame(history("t2", text: String(repeating: "a", count: RemoteConnection.maxFrameBytes)), size: 30_000_000)),
            (.binary, deflatedFrame(history("t3", text: long))),
            Self.last,
        ] }
        #expect(try await hears(from: core.port) == ["history t1", "notice one", "unreadable session.history t2 tooLarge(bytes: 30000000)", "history t3"])
        #expect(core.features.count == 1)
    }

    @Test func `a damaged frame ends the connection, and the next one asks for plain frames`() async throws {
        let core = try await FramesCore { turn in
            turn == 0 ? [(.binary, deflatedFrame(history("t1", text: "x"), size: 7)), (.text, Data(#"{"type":"notice","message":"lost"}"#.utf8))] : [Self.last]
        }
        #expect(try await hears(from: core.port) == ["reconnecting"])
        #expect(core.features.map { $0.contains("deflated-frames") } == [true, false])
    }
    @Test func `a connection that drops inside a frame is no damaged frame, so the next one still asks for deflated frames`() async throws {
        let whole = deflatedFrame(history("t1", text: String((0 ..< 60_000).map { _ in "abcdefghij".randomElement()! })))
        let core = try await CutCore(frame: whole, sent: whole.count / 2)
        #expect(try await hears(from: core.port) == ["reconnecting"])
        #expect(core.features.map { $0.contains("deflated-frames") } == [true, true])
    }
}

// A core over plain TCP, since a WebSocket listener sends only whole frames. It drops the first connection after `sent`
// bytes of the frame that follows its welcome.
private final class CutCore: Sendable {
    let port: Int
    private let listener: NWListener
    private let hellos = Hellos()
    var features: [Set<String>] { hellos.features }

    init(frame: Data, sent: Int) async throws {
        listener = try NWListener(using: .tcp, on: .any)
        let queue = DispatchQueue(label: "test.cut.server"), hellos = hellos
        let (ready, listening) = AsyncStream.makeStream(of: Void.self)
        listener.stateUpdateHandler = { if case .ready = $0 { listening.yield() } }
        listener.newConnectionHandler = { conn in
            @Sendable func send(_ data: Data, then done: @escaping @Sendable () -> Void = {}) {
                conn.send(content: data, completion: .contentProcessed { _ in done() })
            }
            @Sendable func text(_ json: String) { send(Self.header(0x81, json.utf8.count) + Data(json.utf8)) }
            @Sendable func read() {
                conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, error in
                    guard let data, error == nil else { return }
                    let request = String(decoding: data, as: UTF8.self)
                    if let key = request.firstMatch(of: /(?i)sec-websocket-key: (\S+)/)?.1 {
                        let accept = Data(Insecure.SHA1.hash(data: Data("\(key)258EAFA5-E914-47DA-95CA-C5AB0DC85B11".utf8))).base64EncodedString()
                        send(Data("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n".utf8))
                        text(#"{"type":"remote.challenge","nonce":"bm9uY2U=","serverId":"srv","hostname":"Mac"}"#)
                    } else if let message = Self.unmasked(data) {
                        if message["type"] as? String == "remote.auth" { text(#"{"type":"remote.ready","deviceId":"dev","deviceName":"iPhone"}"#) }
                        if message["type"] as? String == "hello" {
                            let turn = hellos.add(message["features"] as? [String] ?? [])
                            text(#"{"type":"welcome","ok":true,"protocol":2,"coreVersion":"test","features":[]}"#)
                            if turn == 0 { send(Self.header(0x82, frame.count) + frame.prefix(sent)) { conn.send(content: nil, isComplete: true, completion: .contentProcessed { _ in conn.cancel() }) } }
                            else { text(#"{"type":"notice","message":"last"}"#) }
                        }
                    }
                    read()
                }
            }
            conn.start(queue: queue)
            read()
        }
        listener.start(queue: queue)
        for await _ in ready { break }
        port = Int(listener.port!.rawValue)
    }

    deinit { listener.cancel() }

    private static func header(_ first: UInt8, _ size: Int) -> Data {
        if size < 126 { return Data([first, UInt8(size)]) }
        return Data([first, 126]) + withUnsafeBytes(of: UInt16(size).bigEndian) { Data($0) }
    }

    private static func unmasked(_ frame: Data) -> [String: Any]? {
        let bytes = [UInt8](frame)
        guard bytes.count > 8, bytes[0] == 0x81 else { return nil }
        let at = bytes[1] & 0x7F == 126 ? 4 : 2, mask = bytes[at ..< at + 4].map { $0 }
        return try? JSONSerialization.jsonObject(with: Data(bytes[(at + 4)...].enumerated().map { $1 ^ mask[$0 % 4] })) as? [String: Any]
    }
}
