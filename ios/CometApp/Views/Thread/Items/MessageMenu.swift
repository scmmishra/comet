import CometKit
import SwiftUI

// The thread whose messages offer Fork and Rewind. Nil in a subagent's steps, which have neither.
struct MessageMenuContext {
    let store: CometStore
    let tabId: String
    let onRewind: (String) -> Void
}

extension EnvironmentValues {
    @Entry var messageMenu: MessageMenuContext? = nil
}

// The menu of one of the user's messages. A view of its own, so the thread reads the rules only when a menu opens.
struct MessageMenu: View {
    let id: String
    let text: String
    let context: MessageMenuContext?

    var body: some View {
        if !text.isEmpty {
            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
        }
        if let context, let actions = context.store.messageActions(tabId: context.tabId, messageId: id) {
            if actions.fork {
                Button("Fork from Here", systemImage: "arrow.triangle.branch") { context.store.forkThread(tabId: context.tabId, from: id) }
            }
            if let rewind = actions.rewind {
                Button("Rewind to Here", systemImage: "arrow.uturn.backward") { context.onRewind(id) }
                    .disabled(rewind == .afterStop)
            }
        }
    }
}
