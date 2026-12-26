import XCTest
@testable import CometKit

@MainActor
final class CometStoreTests: XCTestCase {
    func testStreamingDeltasAndPermissionLifecycle() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        let tab = TabInfo(id: "t1", title: "Test", project: "/repo/desk", agent: .claude)
        store.handleIncoming(.tabs(tabs: [tab], active: "t1"))

        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: true)))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .textDelta(id: "a1", delta: "Hello")))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .textDelta(id: "a1", delta: " world")))

        let perm = ThreadItem.permission(
            id: "p1",
            requestId: "req-1",
            tool: "Bash",
            kind: "command",
            detail: "bun test",
            reason: "Verify tests",
            allowSession: true,
            answered: false
        )
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(perm)))

        var sess = store.session(for: "t1")
        XCTAssertTrue(sess.busy)
        XCTAssertEqual(sess.items.count, 2)
        if case .text(_, let text, _, _, _) = sess.items[0] {
            XCTAssertEqual(text, "Hello world")
        } else {
            XCTFail("Expected accumulated text item")
        }
        XCTAssertNotNil(sess.pendingPermission)
        XCTAssertEqual(store.tabs(inProject: "/repo/desk").count, 1)

        // Filter by needsApproval
        store.filterMode = .needsApproval
        XCTAssertEqual(store.filteredTabs.map(\.id), ["t1"])

        // Answer clears pending permission immediately once sent
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: nil))
        store.answerPermission(tabId: "t1", requestId: "req-1", answer: .allow)
        sess = store.session(for: "t1")
        XCTAssertNil(sess.pendingPermission)
        XCTAssertTrue(store.filteredTabs.isEmpty)
    }
}
