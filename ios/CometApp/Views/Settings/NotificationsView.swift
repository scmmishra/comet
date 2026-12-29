import CometKit
import SwiftUI
import UserNotifications

enum NotificationsStatus {
    case off
    case on
    // iOS does not let Comet show notifications.
    case blocked
    // The Mac runs a Comet that cannot send them.
    case olderMac

    @MainActor
    init(store: CometStore, blocked: Bool) {
        self = if store.connectionState.isConnected && !store.pushSupported { .olderMac }
            else if blocked { .blocked }
            else if store.notificationsOn { .on }
            else { .off }
    }

    static func isBlocked() async -> Bool {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .denied
    }
}

struct NotificationsView: View {
    @Environment(\.openURL) private var openURL
    @Bindable var store: CometStore
    let status: NotificationsStatus
    let onBlocked: () -> Void
    // The switch stays on while iOS asks, and goes back if the user refuses.
    @State private var asking = false

    var body: some View {
        List {
            Group {
                Section {
                    Toggle(isOn: Binding(get: { status == .on || asking }, set: setOn)) { title("Notifications", enabled: canChange) }
                        .disabled(!canChange || asking)
                    if status == .blocked {
                        Button("Open iOS Settings") {
                            if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                        }
                        .cometFont(16)
                        .foregroundStyle(CometTheme.accent)
                    }
                } footer: {
                    Text(explanation)
                }
                if status == .on {
                    Section {
                        Toggle(isOn: $store.finishedTurnsOn) { title("Finished Turns") }
                    } footer: {
                        Text("Also tells you when a thread finishes its work.")
                    }
                    Section {} footer: { notes }
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage("Notifications")
    }

    private var canChange: Bool { status == .on || status == .off }

    private var explanation: String {
        switch status {
        case .off, .on: "Comet tells you when a thread needs your approval, has a question or stops on an error."
        case .blocked: "Notifications for Comet are turned off in iOS Settings. Turn them on there first."
        case .olderMac: "Update Comet on your Mac to use notifications."
        }
    }

    private var notes: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("You only get them while you are away: your Mac is locked, or nobody has touched it for 3 minutes.")
            if UIDevice.current.userInterfaceIdiom == .pad {
                Text("If your iPhone gets them too, it rings and this iPad shows them silently.")
            }
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: "lock.fill")
                    .accessibilityHidden(true)
                Text("End-to-end encrypted. Only your Mac and this device can read them.")
            }
        }
    }

    private func title(_ text: String, enabled: Bool = true) -> some View {
        Text(text)
            .cometFont(16)
            .foregroundStyle(enabled ? CometTheme.fg : CometTheme.fg3)
    }

    private func setOn(_ on: Bool) {
        guard on else {
            store.notificationsOn = false
            return
        }
        asking = true
        Task {
            if (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) == true {
                store.notificationsOn = true
            } else if await NotificationsStatus.isBlocked() {
                onBlocked()
            }
            asking = false
        }
    }
}
