import CometPush
import Foundation
import Testing

struct PushBoxTests {
    // The core's test opens the same file, so the two sides stay in step.
    private struct Fixture: Decodable {
        let key: Data
        let tabId: String
        let title: String
        let body: String
        let box: String
    }

    private func fixture() throws -> Fixture {
        let url = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../core/src/desktop/push-box.fixture.json").standardized
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    @Test func `a box the core made opens`() throws {
        let saved = try fixture()
        let text = try #require(PushBox.open(saved.box, key: saved.key, tabId: saved.tabId))
        #expect(text.title == saved.title)
        #expect(text.body == saved.body)
    }

    @Test func `a box does not open with another key or for another thread`() throws {
        let saved = try fixture()
        #expect(PushBox.open(saved.box, key: Data(count: 32), tabId: saved.tabId) == nil)
        #expect(PushBox.open(saved.box, key: saved.key.prefix(5), tabId: saved.tabId) == nil)
        #expect(PushBox.open(saved.box, key: saved.key, tabId: "another") == nil)
    }

    @Test func `a box that is cut or is not one does not open`() throws {
        let saved = try fixture()
        let bytes = try #require(Data(base64Encoded: saved.box))
        for box in [bytes.dropLast().base64EncodedString(), bytes.prefix(20).base64EncodedString(), "", "not base64!"] {
            #expect(PushBox.open(box, key: saved.key, tabId: saved.tabId) == nil)
        }
    }

    @Test func `a key is 32 bytes and stays until it is deleted`() throws {
        let keys = InMemoryPushKeys()
        #expect(keys.load() == nil)
        let key = try keys.loadOrCreate()
        #expect(key.count == 32)
        #expect(try keys.loadOrCreate() == key)
        #expect(keys.load() == key)
        keys.delete()
        #expect(keys.load() == nil)
        #expect(try keys.loadOrCreate() != key)
    }
}
