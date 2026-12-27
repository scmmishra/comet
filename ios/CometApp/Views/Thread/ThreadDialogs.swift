import CometKit
import SwiftUI

enum ThreadDialog {
    case rename
    case delete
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
            .alert("Rename Thread", isPresented: shown(.rename), presenting: tab) { tab in
                TextField("Name", text: $name)
                Button("Cancel", role: .cancel) {}
                Button("Rename") { store.renameThread(tabId: tab.id, title: name) }
                    .disabled(name.allSatisfy(\.isWhitespace))
            }
            .alert("Delete thread?", isPresented: shown(.delete), presenting: tab) { tab in
                Button("Cancel", role: .cancel) {}
                Button("Delete", role: .destructive) { store.deleteThread(tabId: tab.id) }
            } message: { tab in
                Text("“\(tab.title)” and its transcript are deleted from your Mac. If \(store.agentName(tab.agent)) is working, it stops. This cannot be undone.")
            }
    }

    private func shown(_ dialog: ThreadDialog) -> Binding<Bool> {
        Binding { asking == dialog } set: { if !$0, asking == dialog { asking = nil } }
    }
}
