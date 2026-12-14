import Foundation
import Network
import XCTest
@testable import CometKit

final class UnreadableFrameConnectionTests: XCTestCase {
    func testFramesTheAppCannotReadAreReportedAndTheConnectionStays() async throws {
        let queue = DispatchQueue(label: "test.ws.unreadable")
        let wsOpts = NWProtocolWebSocket.Options()
        wsOpts.autoReplyPing = true
        wsOpts.setClientRequestHandler(queue) { _, _ in .init(status: .accept, subprotocol: nil, additionalHeaders: nil) }
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOpts, at: 0)
        let listener = try NWListener(using: params, on: .any)
        let ready = expectation(description: "listener ready")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }

        let oversize = "{\"type\":\"session.history\",\"tabId\":\"t1\",\"items\":[{\"type\":\"text\",\"id\":\"x\",\"text\":\""
            + String(repeating: "a", count: RemoteConnection.maxFrameBytes) + "\"}]}"
        listener.newConnectionHandler = { conn in
            @Sendable func send(_ data: Data) {
                let ctx = NWConnection.ContentContext(identifier: "srv", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
                conn.send(content: data, contentContext: ctx, isComplete: true, completion: .contentProcessed { _ in })
            }
            @Sendable func send(_ json: [String: Any]) { send(try! JSONSerialization.data(withJSONObject: json)) }
            @Sendable func readLoop() {
                conn.receiveMessage { data, _, _, _ in
                    guard let data,
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let type = obj["type"] as? String
                    else { return }
                    if type == "remote.auth" { send(["type": "remote.ready", "deviceId": "d", "deviceName": "iPhone"]) }
                    if type == "hello" {
                        send(["type": "welcome", "ok": true, "protocol": 1, "minProtocol": 1, "maxProtocol": 1, "coreVersion": "1.0.0",
                              "features": [], "home": "/Users/me", "hostname": "Mac.local", "instance": "test"])
                        send(Data(oversize.utf8))
                        send(Data(#"{"type":"session.history","tabId":"t2","items":5}"#.utf8))
                        send(["type": "notice", "message": "after"])
                    }
                    readLoop()
                }
            }
            conn.stateUpdateHandler = { state in
                if case .ready = state {
                    send(["type": "remote.challenge", "nonce": "bm9uY2U=", "serverId": "s", "hostname": "Mac"])
                    readLoop()
                }
            }
            conn.start(queue: queue)
        }
        listener.start(queue: queue)
        await fulfillment(of: [ready], timeout: 5)

        final class Events: @unchecked Sendable {
            let lock = NSLock()
            var unreadable: [UnreadableFrame] = []
            var reconnects = 0
        }
        let events = Events()
        let after = expectation(description: "message after the unreadable frames")
        let client = RemoteConnection(credentials: InMemoryCredentialStore()) { event in
            events.lock.lock()
            defer { events.lock.unlock() }
            switch event {
            case .unreadable(let frame): events.unreadable.append(frame)
            case .reconnecting, .disconnected: events.reconnects += 1
            case .message(.notice("after")): after.fulfill()
            default: break
            }
        }
        let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: nil, ip: "127.0.0.1", port: Int(listener.port!.rawValue), serverId: "s")
        await client.connect(mode: .auth(mac))
        await fulfillment(of: [after], timeout: 15)

        let (unreadable, reconnects) = events.lock.withLock { (events.unreadable, events.reconnects) }
        XCTAssertEqual(unreadable, [
            UnreadableFrame(reason: .tooLarge(bytes: oversize.utf8.count), type: "session.history", tabId: "t1"),
            UnreadableFrame(reason: .malformed, type: "session.history", tabId: "t2"),
        ])
        XCTAssertEqual(reconnects, 0)

        await client.disconnect()
        listener.cancel()
    }
}
