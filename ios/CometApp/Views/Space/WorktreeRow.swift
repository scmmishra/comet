import CometKit
import SwiftUI

// The worktree a thread runs in, with a button that removes it.
struct WorktreeRow: View {
    let store: CometStore
    let tabId: String
    let space: Space

    private var removal: WorktreeRemoval? { store.worktreeRemovals[tabId] }

    var body: some View {
        HStack(spacing: 6) {
            Text("Worktree")
                .foregroundStyle(CometTheme.fg)
                .fixedSize()
            Spacer(minLength: 12)
            Text(ProjectIdentity.folderName(space.root))
                .foregroundStyle(CometTheme.fg2)
                .truncationMode(.middle)
            if removal?.isWorking == true {
                Spinner(size: .small)
                    .frame(width: 32, height: 32)
                    .accessibilityLabel("Working")
            } else {
                Button { store.checkWorktree(tabId: tabId) } label: {
                    Image(systemName: "trash")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CometTheme.fg2)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!store.canSend)
                .opacity(store.canSend ? 1 : 0.45)
                .hoverEffect(.highlight)
                .accessibilityLabel("Remove Worktree")
            }
        }
        .cometFont(16)
        .lineLimit(1)
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .frame(minHeight: 50)
        .alert("Remove this worktree?", isPresented: Binding { removal?.losses != nil } set: { if !$0 { store.dropWorktreeQuestion(tabId: tabId) } }, presenting: removal?.losses) { _ in
            Button("Cancel", role: .cancel) {}
            Button("Remove Worktree", role: .destructive) { store.removeWorktree(tabId: tabId) }
        } message: { Text($0.words(place: store.displayPath(space.root))) }
        .onDisappear { store.dropWorktreeQuestion(tabId: tabId) }
    }
}
