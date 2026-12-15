import CometKit
import SwiftUI

struct NoThreadView: View {
    @Bindable var store: CometStore
    let covered: Bool
    // The sidebar slid over the thread would cover half the message, so it hides until the sidebar goes.
    let underSidebar: Bool
    let leading: ThreadHeader.Leading
    let onNewThread: () -> Void

    @Environment(\.hardwareKeyboard) private var keyboard

    var body: some View {
        CenteredMessage(title: "No thread open", message: "Pick a thread in the sidebar, or start a new one.") {
            VStack(spacing: 12) {
                Button(action: onNewThread) {
                    Label("New Thread", systemImage: "plus")
                }
                .buttonStyle(CapsuleButtonStyle(height: 46))
                .hoverEffect(.lift)
                if keyboard {
                    HStack(spacing: 6) {
                        KeyCap(text: "⌘")
                        KeyCap(text: "T")
                    }
                    .accessibilityHidden(true)
                }
            }
        }
        .opacity(underSidebar ? 0 : 1)
        .overlay(alignment: .topLeading) {
            ShowSidebarButton(leading: leading, attention: store.otherAttention(excluding: nil))
        }
        .overlay(alignment: .bottom) {
            if !covered, let notice = store.notice {
                NoticeToast(notice: notice, onDismiss: store.dismissNotice)
            }
        }
        .background(CometTheme.ground.ignoresSafeArea())
    }
}
