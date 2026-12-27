import Foundation
import Testing
@testable import CometKit

@MainActor
struct TerminalInputTests {
    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.sentBytesForTesting = []
        store.handleConnectionEvent(.connected(
            mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"),
            coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.terminalRead]
        ))
        store.sentForTesting = []
        return store
    }

    @Test func `an input frame is the core's: its kind, the length of the id, the id and the bytes`() {
        #expect(TerminalInput.frame(id: "term-2", Data("ls\r".utf8)) == Data([2, 6] + Array("term-2".utf8) + Array("ls\r".utf8)))
        #expect(TerminalInput.frame(id: "é", Data([3])) == Data([2, 2, 0xC3, 0xA9, 3]))
        #expect(TerminalInput.frame(id: "", Data([3])) == nil)
        #expect(TerminalInput.frame(id: String(repeating: "a", count: 256), Data([3])) == nil)
    }

    @Test func `a line goes with Return, an empty one is Return alone, and Control-C is its own byte`() {
        let store = store()
        #expect(store.typeInTerminal("s1", line: "git status"))
        #expect(store.typeInTerminal("s1", line: ""))
        store.interruptTerminal("s1")
        #expect(store.sentBytesForTesting?.count == 3)
        #expect(store.sentBytesForTesting == [Data("git status\r".utf8), Data("\r".utf8), Data([3])].compactMap { TerminalInput.frame(id: "s1", $0) })
        #expect(store.sentForTesting == [], "typing opens nothing")
    }

    @Test func `a line with no connection stays with the user`() {
        let store = store()
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(!store.typeInTerminal("s1", line: "rm -rf build"))
        #expect(store.sentBytesForTesting == [])
        #expect(store.notice?.message == CometStore.unreachable)
    }
}
