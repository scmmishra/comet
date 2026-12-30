import CometPush
import CryptoKit
import Foundation
import Testing
@testable import CometKit

@MainActor
struct PushNotificationsTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let keys = InMemoryPushKeys()
    private let off: NSDictionary = ["type": "push.register"]

    private func withStore(_ body: (CometStore, UserDefaults) throws -> Void) throws {
        let name = "PushNotificationsTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        try body(store(defaults), defaults)
    }

    private func store(_ defaults: UserDefaults) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore(), pushKeys: keys, defaults: defaults)
        store.sentForTesting = []
        return store
    }

    private func connect(_ store: CometStore, features: Set<String> = [CometProtocol.push], newlyPaired: Bool = false) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: features, newlyPaired: newlyPaired))
    }

    // The messages since the last call.
    private func sent(_ store: CometStore) -> [NSDictionary] {
        defer { store.sentForTesting = [] }
        return (store.sentForTesting ?? []).map { (try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? NSDictionary) ?? ["unreadable": $0] }
    }

    private func on(finished: Bool = false, token: String = "ab12", phone: Bool = true) -> NSDictionary {
        let key = keys.load()?.base64EncodedString() ?? "no key"
        return ["type": "push.register", "push": ["token": token, "key": key, "finished": finished, "phone": phone]]
    }

    // A box as the Mac seals one for this device and tab.
    private func box(_ tabId: String, key: Data? = nil) throws -> String {
        let text = try JSONSerialization.data(withJSONObject: ["title": "Approval needed", "body": "Fix the build"])
        let sealed = try AES.GCM.seal(text, using: SymmetricKey(data: try key ?? keys.loadOrCreate()), authenticating: Data(tabId.utf8))
        return try #require(sealed.combined).base64EncodedString()
    }

    private func tabs(_ ids: String...) -> IncomingMessage {
        .tabs(tabs: ids.map { TabInfo(id: $0, title: $0, project: "/code/web", agent: .claude) }, active: ids.first)
    }

    @Test func `both settings start off, and a restart keeps them`() throws {
        try withStore { store, defaults in
            #expect(!store.notificationsOn && !store.finishedTurnsOn)
            store.notificationsOn = true
            store.finishedTurnsOn = true
            let next = self.store(defaults)
            #expect(next.notificationsOn && next.finishedTurnsOn)
        }
    }

    @Test func `with a token, every connection registers`() throws {
        try withStore { store, _ in
            store.notificationsOn = true
            store.setPushDevice(token: "ab12", phone: true)
            #expect(sent(store).isEmpty, "nothing goes without a connection")
            #expect(keys.load() == nil, "and no key is made")
            connect(store)
            #expect(sent(store) == [on()])
            connect(store)
            #expect(sent(store) == [on()])
        }
    }

    @Test func `without a token, nothing goes until iOS gives one`() throws {
        try withStore { store, _ in
            connect(store)
            _ = sent(store)
            store.notificationsOn = true
            store.finishedTurnsOn = true
            store.setPushDevice(token: nil, phone: false)
            connect(store)
            #expect(sent(store).isEmpty)
            #expect(keys.load() == nil)
            store.setPushDevice(token: "ab12", phone: false)
            #expect(sent(store) == [on(finished: true, phone: false)])
            store.setPushDevice(token: "ab12", phone: false)
            #expect(sent(store).isEmpty, "the same token is no news")
            store.setPushDevice(token: "cd34", phone: false)
            #expect(sent(store) == [on(finished: true, token: "cd34", phone: false)])
        }
    }

    @Test func `off says so on every connection, and a changed setting goes at once`() throws {
        try withStore { store, _ in
            store.setPushDevice(token: "ab12", phone: true)
            connect(store)
            #expect(sent(store) == [off])
            #expect(keys.load() == nil)
            store.notificationsOn = true
            #expect(sent(store) == [on()])
            store.finishedTurnsOn = true
            #expect(sent(store) == [on(finished: true)])
            store.finishedTurnsOn = true
            #expect(sent(store).isEmpty)
            store.notificationsOn = false
            #expect(sent(store) == [off])
        }
    }

    @Test func `a new pairing makes a new key, and a reconnect or a cancelled pairing keeps it`() throws {
        try withStore { store, _ in
            store.notificationsOn = true
            store.setPushDevice(token: "ab12", phone: true)
            connect(store, newlyPaired: true)
            let first = try #require(keys.load())
            connect(store)
            store.handleConnectionEvent(.pairingPending(confirmCode: "482 913", hostname: "Mac", expiresAt: .now))
            store.cancelPairing()
            #expect(keys.load() == first)
            connect(store, newlyPaired: true)
            #expect(try #require(keys.load()) != first)
            #expect(sent(store).last == on())
        }
    }

    @Test func `a new pairing drops the old key, also while notifications are off`() throws {
        try withStore { store, _ in
            _ = try keys.loadOrCreate()
            connect(store, features: [], newlyPaired: true)
            #expect(keys.load() == nil)
        }
    }

    @Test func `unpair turns push off on the Mac and deletes the key`() throws {
        try withStore { store, _ in
            store.notificationsOn = true
            store.setPushDevice(token: "ab12", phone: true)
            connect(store)
            _ = sent(store)
            store.unpair()
            #expect(sent(store) == [off])
            #expect(keys.load() == nil)
            #expect(store.connectionState == .unpaired)

            _ = try keys.loadOrCreate()
            store.unpair()
            #expect(sent(store).isEmpty, "no Mac is connected")
            #expect(keys.load() == nil)
        }
    }

    @Test func `blocked by iOS turns notifications off on the Mac, and unblocked turns nothing on`() throws {
        try withStore { store, defaults in
            store.setPushDevice(token: "ab12", phone: true)
            store.notificationsOn = true
            connect(store)
            _ = sent(store)
            store.setNotificationsBlocked(true)
            #expect(store.notificationsBlocked && !store.notificationsOn)
            #expect(sent(store) == [off])
            #expect(!self.store(defaults).notificationsOn, "a restart keeps it off")
            store.setNotificationsBlocked(false)
            #expect(!store.notificationsBlocked && !store.notificationsOn)
            #expect(sent(store).isEmpty)
        }
    }

    @Test func `blocked without a connection turns notifications off on the next one`() throws {
        try withStore { store, _ in
            store.setPushDevice(token: "ab12", phone: true)
            store.notificationsOn = true
            store.setNotificationsBlocked(true)
            #expect(sent(store).isEmpty)
            connect(store)
            #expect(sent(store) == [off])
        }
    }

    @Test func `a core without the feature and the demo get nothing`() throws {
        try withStore { store, _ in
            store.setPushDevice(token: "ab12", phone: true)
            connect(store, features: [])
            #expect(!store.pushSupported)
            store.notificationsOn = true
            store.notificationsOn = false
            store.enableDemoMode()
            #expect(store.pushSupported, "the demo shows the page as it is")
            store.notificationsOn = true
            store.unpair()
            #expect(sent(store).isEmpty)
            #expect(keys.load() == nil)
        }
    }

    @Test func `a tapped notification opens its thread`() throws {
        try withStore { store, _ in
            connect(store)
            store.handleIncoming(tabs("a", "b"))
            store.openFromNotification(tabId: "b", box: try box("b"))
            let first = try #require(store.lastOpened)
            #expect(first.tabId == "b")
            store.openFromNotification(tabId: "b", box: try box("b"))
            #expect(store.lastOpened != first, "a second tap opens it again")
        }
    }

    @Test func `a tap before the tabs arrive opens its thread when they do, once`() throws {
        try withStore { store, _ in
            store.openFromNotification(tabId: "b", box: try box("b"))
            #expect(store.lastOpened == nil)
            connect(store)
            store.handleIncoming(tabs("a", "b"))
            #expect(store.lastOpened?.tabId == "b")
            store.leaveTab()
            store.handleIncoming(tabs("a", "b"))
            #expect(store.lastOpened == nil)
        }
    }

    @Test func `a tap opens no thread unless the Mac sealed the notification for it`() throws {
        try withStore { store, _ in
            connect(store)
            store.handleIncoming(tabs("a", "b"))
            store.openFromNotification(tabId: "b", box: "AAAA")
            store.openFromNotification(tabId: "b", box: try box("a"))
            store.openFromNotification(tabId: "b", box: try box("b", key: Data(repeating: 7, count: 32)))
            #expect(store.lastOpened == nil)
            store.openFromNotification(tabId: "b", box: try box("b"))
            #expect(store.lastOpened?.tabId == "b")
        }
    }

    @Test func `a tap on a thread that is gone is dropped at the next tabs`() throws {
        try withStore { store, _ in
            connect(store)
            store.handleIncoming(tabs("a"))
            store.openFromNotification(tabId: "b", box: try box("b"))
            store.handleIncoming(tabs("a"))
            store.handleIncoming(tabs("a", "b"))
            #expect(store.lastOpened == nil)
        }
    }

    @Test func `the thread on screen is the one shown`() throws {
        try withStore { store, _ in
            connect(store)
            store.handleIncoming(tabs("a"))
            #expect(store.shownTabId == nil)
            store.openTab("a")
            #expect(store.shownTabId == "a")
            store.leaveTab()
            #expect(store.shownTabId == nil)
        }
    }
}
