import CometPush
import Foundation
import UserNotifications

// Puts the decrypted text on a notification. One it cannot open, as before the first unlock, shows as it came.
final class NotificationService: UNNotificationServiceExtension {
    private var content = UNNotificationContent()
    private var contentHandler: ((UNNotificationContent) -> Void)?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        content = request.content
        self.contentHandler = contentHandler
        contentHandler(opened(request.content) ?? request.content)
    }

    override func serviceExtensionTimeWillExpire() {
        contentHandler?(content)
    }

    private func opened(_ content: UNNotificationContent) -> UNNotificationContent? {
        guard let tabId = content.userInfo["tabId"] as? String,
              let box = content.userInfo["box"] as? String,
              let group = Bundle.main.object(forInfoDictionaryKey: "CometPushGroup") as? String,
              let key = KeychainPushKeys(group: group).load(),
              let text = PushBox.open(box, key: key, tabId: tabId),
              let opened = content.mutableCopy() as? UNMutableNotificationContent
        else { return nil }
        opened.title = text.title
        opened.body = text.body
        return opened
    }
}
