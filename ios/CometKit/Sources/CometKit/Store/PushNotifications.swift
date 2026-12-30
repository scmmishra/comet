import CometPush
import Foundation

// What this device wants of notifications, and what iOS gave it for them.
struct PushState {
    var notificationsOn: Bool
    var finishedTurnsOn: Bool
    var blocked = false
    // The device token from APNs, in hex. iOS gives it some time after the app asks.
    var token: String?
    var phone = false
    // The tab of a tapped notification, until the core says which tabs it has.
    var tabToOpen: String?

    static let notificationsKey = "comet.push.notifications"
    static let finishedTurnsKey = "comet.push.finishedTurns"

    init(defaults: UserDefaults) {
        notificationsOn = defaults.bool(forKey: Self.notificationsKey)
        finishedTurnsOn = defaults.bool(forKey: Self.finishedTurnsKey)
    }
}

struct PushRegistration: Encodable {
    let token: String
    let key: String
    let finished: Bool
    let phone: Bool
}

extension CometStore {
    // Approvals, questions and errors.
    public var notificationsOn: Bool {
        get { push.notificationsOn }
        set {
            guard push.notificationsOn != newValue else { return }
            push.notificationsOn = newValue
            defaults.set(newValue, forKey: PushState.notificationsKey)
            registerPush()
        }
    }

    public var finishedTurnsOn: Bool {
        get { push.finishedTurnsOn }
        set {
            guard push.finishedTurnsOn != newValue else { return }
            push.finishedTurnsOn = newValue
            defaults.set(newValue, forKey: PushState.finishedTurnsKey)
            registerPush()
        }
    }

    // iOS does not let Comet show notifications.
    public var notificationsBlocked: Bool { push.blocked }

    // Also turns notifications off, or the Mac would keep sending them, and silence an iPad for a phone that cannot ring.
    public func setNotificationsBlocked(_ blocked: Bool) {
        push.blocked = blocked
        if blocked { notificationsOn = false }
    }

    public var pushSupported: Bool {
        demoMode || coreFeatures.contains(CometProtocol.push)
    }

    // The thread on screen, whose notifications show no banner.
    public var shownTabId: String? { viewedTabId }

    // `token` is nil when iOS refused one.
    public func setPushDevice(token: String?, phone: Bool) {
        guard push.token != token || push.phone != phone else { return }
        push.token = token
        push.phone = phone
        registerPush()
    }

    // Whoever has the device's token can send a notification that names any tab. Only the Mac can seal a box for it,
    // so a tap opens a tab only if the notification's box opens for that tab.
    public func openFromNotification(tabId: String, box: String) {
        guard let key = pushKeys.load(), PushBox.open(box, key: key, tabId: tabId) != nil else { return }
        push.tabToOpen = tabId
        if tabs.contains(where: { $0.id == tabId }) { openTappedTab() }
    }

    // A tab the core no longer has is dropped, so it cannot open later by surprise.
    func openTappedTab() {
        guard let tabId = push.tabToOpen else { return }
        push.tabToOpen = nil
        if tabs.contains(where: { $0.id == tabId }) { lastOpened = OpenedTab(tabId: tabId) }
    }

    func registerPush() {
        guard !demoMode, pushSupported else { return }
        guard push.notificationsOn else {
            sendOutbound { try OutboundMessage.pushRegister(nil) }
            return
        }
        // The core would read a message without a token as off.
        guard let token = push.token else { return }
        sendOutbound {
            try OutboundMessage.pushRegister(PushRegistration(
                token: token,
                key: self.pushKeys.loadOrCreate().base64EncodedString(),
                finished: self.push.finishedTurnsOn,
                phone: self.push.phone
            ))
        }
    }
}

extension OutboundMessage {
    static func pushRegister(_ push: PushRegistration?) throws -> String {
        struct Payload: Encodable {
            let type = "push.register"
            let push: PushRegistration?
        }
        return try encodeEncodable(Payload(push: push))
    }
}
