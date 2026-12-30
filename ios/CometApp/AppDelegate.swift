import CometKit
import UIKit
import UserNotifications

final class AppDelegate: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    var store: CometStore?

    // A tap that starts the app is lost if no delegate is set by the end of the launch.
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    // A debug build gets a token of Apple's sandbox, and the relay sends to production only. So it never registers.
    // Neither does Mac Catalyst, which has no push entitlement.
    func setPushRegistered(_ registered: Bool) {
        #if !DEBUG && !targetEnvironment(macCatalyst)
        if registered {
            UIApplication.shared.registerForRemoteNotifications()
        } else {
            UIApplication.shared.unregisterForRemoteNotifications()
            setPushToken(nil)
        }
        #endif
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        setPushToken(deviceToken.map { String(format: "%02x", $0) }.joined())
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        setPushToken(nil)
    }

    private func setPushToken(_ token: String?) {
        store?.setPushDevice(token: token, phone: UIDevice.current.userInterfaceIdiom == .phone)
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let tabId = notification.request.content.tabId
        completionHandler(tabId != nil && tabId == store?.shownTabId ? [] : [.banner, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let content = response.notification.request.content
        if let tabId = content.tabId, let box = content.userInfo["box"] as? String { store?.openFromNotification(tabId: tabId, box: box) }
        completionHandler()
    }
}

private extension UNNotificationContent {
    var tabId: String? { userInfo["tabId"] as? String }
}
