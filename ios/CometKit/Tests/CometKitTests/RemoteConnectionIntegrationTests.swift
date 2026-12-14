import CryptoKit
import Foundation
import Network
import XCTest
@testable import CometKit

final class RemoteConnectionIntegrationTests: XCTestCase {
    func testPairingAndReconnectAuthFlowOverRealWebSocket() async throws {
        let serverId = "test-server-id"
        let nonce = "cmFuZG9tLW5vbmNl"
        let pairingCode = "AB23-CD45"
        let issuedDeviceId = "dev-123"
        let serverQueue = DispatchQueue(label: "test.ws.server")

        let wsOpts = NWProtocolWebSocket.Options()
        wsOpts.autoReplyPing = true
        wsOpts.setClientRequestHandler(serverQueue) { _, _ in
            return .init(status: .accept, subprotocol: nil, additionalHeaders: nil)
        }
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOpts, at: 0)

        let listener = try NWListener(using: params, on: .any)
        let readyPort = expectation(description: "listener ready")
        let pairSawConfirm = expectation(description: "pair pending received")
        let connectedAfterPair = expectation(description: "connected after pair")
        let authedReconnect = expectation(description: "authenticated reconnect")

        listener.stateUpdateHandler = { state in
            if case .ready = state { readyPort.fulfill() }
        }

        final class ServerBox: @unchecked Sendable {
            var seenConnections = 0
        }
        let box = ServerBox()

        listener.newConnectionHandler = { conn in
            box.seenConnections += 1
            let isFirst = box.seenConnections == 1

            @Sendable func send(_ json: [String: Any]) {
                let data = try! JSONSerialization.data(withJSONObject: json)
                let meta = NWProtocolWebSocket.Metadata(opcode: .text)
                let ctx = NWConnection.ContentContext(identifier: "srv", metadata: [meta])
                conn.send(content: data, contentContext: ctx, isComplete: true, completion: .contentProcessed { _ in })
            }

            @Sendable func readLoop() {
                conn.receiveMessage { data, _, _, _ in
                    guard let data,
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let type = obj["type"] as? String
                    else { return }

                    switch type {
                    case "remote.pair":
                        let pub = obj["publicKey"] as! String
                        let confirm = DeviceCrypto.deriveConfirmCode(
                            serverId: serverId,
                            nonce: nonce,
                            pairingCode: pairingCode,
                            publicKeyBase64: pub
                        )
                        send(["type": "remote.pair.pending", "confirmCode": confirm, "expiresAt": 9_999_999_999_000.0])
                        // Simulate Mac user clicking Approve
                        serverQueue.asyncAfter(deadline: .now() + .milliseconds(40)) {
                            send(["type": "remote.ready", "deviceId": issuedDeviceId, "deviceName": "Test iPhone"])
                        }
                    case "remote.auth":
                        XCTAssertEqual(obj["deviceId"] as? String, issuedDeviceId)
                        send(["type": "remote.ready", "deviceId": issuedDeviceId, "deviceName": "Test iPhone"])
                    case "hello":
                        send([
                            "type": "welcome",
                            "ok": true,
                            "protocol": 1,
                            "minProtocol": 1,
                            "maxProtocol": 1,
                            "coreVersion": "0.1.0-test",
                            "features": [],
                            "home": "/Users/test",
                            "hostname": "Test-Mac",
                            "instance": "test",
                        ])
                        if !isFirst {
                            authedReconnect.fulfill()
                        }
                    default:
                        break
                    }
                    readLoop()
                }
            }

            conn.stateUpdateHandler = { state in
                if case .ready = state {
                    send(["type": "remote.challenge", "nonce": nonce, "serverId": serverId, "hostname": "Test-Mac"])
                    readLoop()
                }
            }
            conn.start(queue: serverQueue)
        }

        listener.start(queue: serverQueue)
        await fulfillment(of: [readyPort], timeout: 5)
        let port = Int(listener.port!.rawValue)

        let store = InMemoryCredentialStore()
        final class Counter: @unchecked Sendable { var connects = 0 }
        let counter = Counter()

        let client = RemoteConnection(credentials: store) { event in
            switch event {
            case .pairingPending:
                pairSawConfirm.fulfill()
            case .connected(let mac, let ver):
                XCTAssertEqual(mac.deviceId, issuedDeviceId)
                XCTAssertEqual(ver, "0.1.0-test")
                counter.connects += 1
                if counter.connects == 1 {
                    connectedAfterPair.fulfill()
                }
            default:
                break
            }
        }

        await client.connect(mode: .pair(host: nil, ip: "127.0.0.1", port: port, pairingCode: pairingCode, deviceName: "Test iPhone"))
        await fulfillment(of: [pairSawConfirm, connectedAfterPair], timeout: 5)

        // Now disconnect and reconnect purely using saved PairedMac (remote.auth).
        await client.disconnect()
        let saved = try XCTUnwrap(store.loadPairedMac())
        await client.connect(mode: .auth(saved))
        await fulfillment(of: [authedReconnect], timeout: 5)

        await client.disconnect()
        listener.cancel()
    }

    func testLocalUnixSocketConnectsToRealBunServe() async throws {
        let bunCandidates = [
            "/Users/shivammishra/.bun/bin/bun",
            "/opt/homebrew/bin/bun",
            "/usr/local/bin/bun",
        ]
        guard let bunPath = bunCandidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
            throw XCTSkip("bun not found")
        }

        let sockPath = "/tmp/comet-kit-test-\(UUID().uuidString.prefix(8)).sock"
        defer { try? FileManager.default.removeItem(atPath: sockPath) }

        let script = """
        const server = Bun.serve({
          unix: \(String(reflecting: sockPath)),
          fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("426", { status: 426 }); },
          websocket: {
            message(ws, raw) {
              const msg = JSON.parse(String(raw));
              if (msg.type === "hello") {
                ws.send(JSON.stringify({ type: "welcome", ok: true, protocol: 1, minProtocol: 1, maxProtocol: 1, coreVersion: "bun-unix-test", features: [], home: "/tmp", hostname: "Local-Bun-Mac", instance: "test" }));
                ws.send(JSON.stringify({ type: "tabs", tabs: [{ id: "bun-1", title: "Live core tab", project: "/repo/desk", agent: "claude", model: "default", permissionMode: "auto", terminals: [] }], active: "bun-1" }));
              }
            }
          }
        });
        console.log("READY");
        setTimeout(() => { server.stop(true); process.exit(0); }, 10000);
        """

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: bunPath)
        proc.arguments = ["-e", script]
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = Pipe()
        try proc.run()
        defer { if proc.isRunning { proc.terminate() } }

        // Wait until Bun creates the Unix socket.
        let deadline = Date().addingTimeInterval(3)
        while !FileManager.default.fileExists(atPath: sockPath) && Date() < deadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: sockPath), "Bun failed to bind Unix socket")

        let credStore = InMemoryCredentialStore()
        let connectedExp = expectation(description: "unix connected")
        let tabsExp = expectation(description: "received tabs from Bun.serve")

        let client = RemoteConnection(credentials: credStore) { event in
            switch event {
            case .connected(let mac, let ver):
                XCTAssertEqual(mac.hostname, "Local-Bun-Mac")
                XCTAssertEqual(ver, "bun-unix-test")
                connectedExp.fulfill()
            case .message(.tabs(let tabs, let active)):
                XCTAssertEqual(active, "bun-1")
                XCTAssertEqual(tabs.first?.title, "Live core tab")
                tabsExp.fulfill()
            default:
                break
            }
        }

        await client.connect(mode: .localUnix(path: sockPath))
        await fulfillment(of: [connectedExp, tabsExp], timeout: 5)
        XCTAssertNil(credStore.loadPairedMac(), "Local dev connection must not overwrite saved Tailscale pairing")
        await client.disconnect()
    }
}
