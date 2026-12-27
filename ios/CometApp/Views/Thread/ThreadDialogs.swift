import CometKit
import SwiftUI

enum ThreadDialog: Equatable {
    case rename
    case delete(sessionId: String)
}

// What the thread's ⋯ menu asks before it renames or deletes the thread.
struct ThreadDialogs: ViewModifier {
    let store: CometStore
    let tab: TabInfo?
    @Binding var asking: ThreadDialog?
    @State private var name = ""

    func body(content: Content) -> some View {
        content
            .onChange(of: asking) { _, asking in
                if asking == .rename { name = tab?.title ?? "" }
            }
            .alert("Rename Thread", isPresented: shown { $0 == .rename }, presenting: tab) { tab in
                TextField("Name", text: $name)
                Button("Cancel", role: .cancel) {}
                Button("Rename") { store.renameThread(tabId: tab.id, title: name) }
                    .disabled(name.allSatisfy(\.isWhitespace))
            }
            .alert("Delete thread?", isPresented: shown { if case .delete = $0 { true } else { false } }, presenting: deleting) { tab, sessionId in
                Button("Cancel", role: .cancel) {}
                Button("Delete", role: .destructive) { store.deleteThread(tabId: tab.id, sessionId: sessionId) }
            } message: { tab, _ in
                Text("“\(tab.title)” and its transcript are deleted from your Mac. If \(store.agentName(tab.agent)) is working, it stops. This cannot be undone.")
            }
    }

    private var deleting: (TabInfo, String)? {
        if let tab, case .delete(let sessionId) = asking { (tab, sessionId) } else { nil }
    }

    private func shown(_ dialog: @escaping (ThreadDialog) -> Bool) -> Binding<Bool> {
        Binding { asking.map(dialog) == true } set: { if !$0, asking.map(dialog) == true { asking = nil } }
    }
}
