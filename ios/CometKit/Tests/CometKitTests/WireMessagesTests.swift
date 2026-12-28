import XCTest
@testable import CometKit

final class WireMessagesTests: XCTestCase {
    private let decoder = JSONDecoder()

    func testTabInfoPreservesDesktopFieldsOnRoundTrip() throws {
        let json = """
        {
          "type": "tabs",
          "active": "t1",
          "tabs": [{
            "id": "t1",
            "title": "Fix bridge",
            "project": "/Users/me/desk",
            "agent": "claude",
            "model": "claude-sonnet-4-6",
            "permissionMode": "auto",
            "terminals": [{"id": "term-1", "title": "zsh", "command": true}],
            "files": [{"id": "f1", "path": "README.md", "line": 12}],
            "panelActive": "review",
            "reviewScope": "git",
            "panelOpen": true
          }]
        }
        """
        let msg = try decoder.decode(IncomingMessage.self, from: Data(json.utf8))
        guard case .tabs(let tabs, let active) = msg else {
            return XCTFail("Expected tabs message")
        }
        XCTAssertEqual(active, "t1")
        XCTAssertEqual(tabs.count, 1)
        XCTAssertEqual(tabs[0].panelActive, "review")
        XCTAssertEqual(tabs[0].panelOpen, true)
        XCTAssertEqual(tabs[0].terminals.count, 1)

        // Ensure encoding back via tabsSave does NOT strip desktop terminal/panel metadata.
        let encoded = try OutboundMessage.tabsSave(tabs: tabs, active: active)
        XCTAssertTrue(encoded.contains("\"term-1\""))
        XCTAssertTrue(encoded.contains("\"panelActive\":\"review\""))
        XCTAssertTrue(encoded.contains("\"panelOpen\":true"))
    }

    func testDecodesSessionHistoryAndFutureItemGracefully() throws {
        let json = """
        {
          "type": "session.history",
          "tabId": "t1",
          "items": [
            { "type": "user", "id": "u1", "text": "Hello" },
            { "type": "text", "id": "a1", "text": "Hi there", "done": true },
            { "type": "permission", "id": "p1", "requestId": "req-1", "tool": "Bash", "kind": "command", "detail": "bun test", "allowSession": true, "answered": false },
            { "type": "future-widget-v9", "id": "w1", "payload": 42 }
          ]
        }
        """
        let msg = try decoder.decode(IncomingMessage.self, from: Data(json.utf8))
        guard case .sessionHistory(let tabId, let items, _, _, _, _) = msg else {
            return XCTFail("Expected session.history")
        }
        XCTAssertEqual(tabId, "t1")
        XCTAssertEqual(items.count, 4)
        XCTAssertEqual(items[3], .unknown(id: "w1", type: "future-widget-v9"))
    }

    func testDecodesAVisualAndItsParts() throws {
        let json = """
        {
          "type": "session.history",
          "tabId": "t1",
          "items": [
            { "type": "visual", "id": "v1", "title": "Flow", "parts": [
              { "type": "markdown", "text": "```mermaid\\nflowchart TD\\n```" },
              { "type": "actions", "options": ["Ship it", "Wait"] },
              { "type": "future-part" }
            ] }
          ]
        }
        """
        let msg = try decoder.decode(IncomingMessage.self, from: Data(json.utf8))
        guard case .sessionHistory(_, let items, _, _, _, _) = msg else {
            return XCTFail("Expected session.history")
        }
        XCTAssertEqual(items, [.visual(id: "v1", title: "Flow", parts: [.markdown("```mermaid\nflowchart TD\n```"), .actions(["Ship it", "Wait"]), .unknown])])
    }

    func testDecodesProjectSpaceAndSessionEvents() throws {
        let spaceJson = """
        {
          "type": "project",
          "project": "/Users/me/desk",
          "part": "space",
          "value": {
            "name": "desk",
            "root": "/Users/me/desk",
            "branch": "main",
            "upstream": { "ahead": 2, "behind": 0 },
            "changes": { "files": 3, "additions": 10, "deletions": 4 }
          }
        }
        """
        let spaceMsg = try decoder.decode(IncomingMessage.self, from: Data(spaceJson.utf8))
        guard case .projectSpace(let project, let space) = spaceMsg else {
            return XCTFail("Expected projectSpace")
        }
        XCTAssertEqual(project, "/Users/me/desk")
        XCTAssertEqual(space?.branch, "main")
        XCTAssertEqual(space?.changes?.additions, 10)

        let deltaJson = """
        {
          "type": "session.event",
          "tabId": "t1",
          "event": { "kind": "text.delta", "id": "a1", "delta": " world" }
        }
        """
        let deltaMsg = try decoder.decode(IncomingMessage.self, from: Data(deltaJson.utf8))
        guard case .sessionEvent(let tabId, .textDelta(let id, let delta)) = deltaMsg else {
            return XCTFail("Expected textDelta")
        }
        XCTAssertEqual(tabId, "t1")
        XCTAssertEqual(id, "a1")
        XCTAssertEqual(delta, " world")
    }

    func testDecodesTabMoved() throws {
        let json = #"{"type":"tab.moved","tabId":"t1","project":"/code/wt"}"#
        let msg = try decoder.decode(IncomingMessage.self, from: Data(json.utf8))
        guard case .tabMoved(let tabId, let project) = msg else {
            return XCTFail("Expected tab.moved")
        }
        XCTAssertEqual(tabId, "t1")
        XCTAssertEqual(project, "/code/wt")
    }

    func testDecodesSessionUnsent() throws {
        let json = #"{"type":"session.unsent","tabId":"t1","text":"Try again","images":[{"mediaType":"image/png","data":"YQ=="}],"newWorktree":true,"clientId":"cid-1"}"#
        let msg = try decoder.decode(IncomingMessage.self, from: Data(json.utf8))
        guard case .sessionUnsent(let tabId, let text, let images, let newWorktree, let clientId) = msg else {
            return XCTFail("Expected session.unsent")
        }
        XCTAssertEqual(tabId, "t1")
        XCTAssertEqual(text, "Try again")
        XCTAssertEqual(images, [ImageAttachment(mediaType: "image/png", data: "YQ==")])
        XCTAssertEqual(newWorktree, true)
        XCTAssertEqual(clientId, "cid-1")
    }

    func testEncodesAndDecodesClientIdOnSendItemsAndQueue() throws {
        let plain = try OutboundMessage.sessionSend(tabId: "t1", text: "Hi")
        let plainObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(plain.utf8)) as? [String: Any])
        XCTAssertNil(plainObj["clientId"])

        let tracked = try OutboundMessage.sessionSend(tabId: "t1", text: "Hi", clientId: "cid-1")
        let trackedObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(tracked.utf8)) as? [String: Any])
        XCTAssertEqual(trackedObj["clientId"] as? String, "cid-1")

        let history = try decoder.decode(IncomingMessage.self, from: Data(#"{"type":"session.history","tabId":"t1","items":[{"type":"user","id":"u1","text":"Hi","clientId":"cid-1"}]}"#.utf8))
        guard case .sessionHistory(_, let items, _, _, _, _) = history,
              case .user(_, _, _, _, _, _, let itemClientId) = items.first else {
            return XCTFail("Expected user item")
        }
        XCTAssertEqual(itemClientId, "cid-1")

        let queue = try decoder.decode(IncomingMessage.self, from: Data(#"{"type":"queue","tabId":"t1","held":false,"messages":[{"id":"q1","text":"Later","clientId":"cid-2"}]}"#.utf8))
        guard case .queue(_, let messages, _) = queue else {
            return XCTFail("Expected queue")
        }
        XCTAssertEqual(messages.first?.clientId, "cid-2")
    }

    func testDecodesQueuedMessageTaskFlag() throws {
        let json = """
        {"type":"queue","tabId":"t1","held":true,"messages":[
          {"id":"m1","text":"User msg"},
          {"id":"m2","text":"Task report","task":true}
        ]}
        """
        let msg = try decoder.decode(IncomingMessage.self, from: Data(json.utf8))
        guard case .queue(_, let messages, let held) = msg else {
            return XCTFail("Expected queue")
        }
        XCTAssertTrue(held)
        XCTAssertEqual(messages.map(\.task), [false, true])
    }

    func testEncodesAssetGetAndDecodesAsset() throws {
        let encoded = try OutboundMessage.assetGet(key: "image:/repo\0shot.png", kind: "image", project: "/repo", path: "shot.png", reqId: "r1")
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any])
        XCTAssertEqual(obj["type"] as? String, "asset.get")
        XCTAssertEqual(obj["key"] as? String, "image:/repo\0shot.png")
        XCTAssertEqual(obj["kind"] as? String, "image")
        XCTAssertEqual(obj["project"] as? String, "/repo")
        XCTAssertEqual(obj["path"] as? String, "shot.png")
        XCTAssertEqual(obj["raster"] as? Bool, true)
        XCTAssertEqual(obj["reqId"] as? String, "r1")

        let ready = try decoder.decode(IncomingMessage.self, from: Data(#"{"type":"asset","key":"k","mediaType":"image/png","data":"YQ==","reqId":"r1"}"#.utf8))
        guard case .asset(let key, let mediaType, let data, let missing, let reqId) = ready else {
            return XCTFail("Expected asset")
        }
        XCTAssertEqual(key, "k")
        XCTAssertEqual(mediaType, "image/png")
        XCTAssertEqual(data, "YQ==")
        XCTAssertFalse(missing)
        XCTAssertEqual(reqId, "r1")

        let absent = try decoder.decode(IncomingMessage.self, from: Data(#"{"type":"asset","key":"k2","missing":true}"#.utf8))
        guard case .asset(_, _, _, let isMissing, _) = absent else {
            return XCTFail("Expected missing asset")
        }
        XCTAssertTrue(isMissing)
    }

    func testEncodesTabReopenAndDecodesTabReopened() throws {
        let encoded = try OutboundMessage.tabReopen()
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any])
        XCTAssertEqual(obj["type"] as? String, "tab.reopen")

        let json = """
        {"type":"tab.reopened","index":1,"tab":{"id":"t9","title":"Old","project":"/repo/desk","agent":"claude","model":"opus","permissionMode":"auto","terminals":[]}}
        """
        let msg = try decoder.decode(IncomingMessage.self, from: Data(json.utf8))
        guard case .tabReopened(let tab, let index) = msg else {
            return XCTFail("Expected tab.reopened")
        }
        XCTAssertEqual(tab.id, "t9")
        XCTAssertEqual(index, 1)
    }
}
