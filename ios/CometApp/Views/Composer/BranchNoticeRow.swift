import CometKit
import SwiftUI

// Above the message box once the user types in a thread whose folder is on another branch now.
struct BranchNoticeRow: View {
    let store: CometStore
    let tabId: String
    let notice: BranchNotice
    @State private var question: String?

    private var canRestore: Bool { notice.canRestore && store.canSend }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.triangle.branch")
                .cometFont(14, weight: .medium)
                .foregroundStyle(CometTheme.fg3)
            VStack(alignment: .leading, spacing: 2) {
                Text("Branch changed from \(Text(notice.change.thread).fontDesign(.monospaced).foregroundStyle(CometTheme.fg))")
                    .cometFont(13.5, weight: .medium)
                    .foregroundStyle(CometTheme.fg2)
                Text(notice.detail)
                    .cometFont(12)
                    .foregroundStyle(CometTheme.fg3)
            }
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
            Button(notice.restoring ? "Restoring…" : "Restore") { question = store.restoreBranch(tabId: tabId) }
                .cometFont(13.5, weight: .semibold)
                .foregroundStyle(canRestore ? CometTheme.accent : CometTheme.fg3)
                .buttonStyle(.plain)
                .disabled(!canRestore)
                .hoverEffect(.highlight)
                .accessibilityLabel(notice.restoring ? "Restoring Branch" : "Restore Branch")
            Button { store.dismissBranchNotice(tabId: tabId, notice.change) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(CometTheme.fg3)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel("Dismiss Branch Change")
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 8)
        .cometGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .onChange(of: notice.change, initial: true) { _, change in store.keepBranchNotice(tabId: tabId, change) }
        .alert("Switch to \(notice.change.thread)?", isPresented: Binding { question != nil } set: { if !$0 { question = nil } }, presenting: question) { _ in
            Button("Cancel", role: .cancel) {}
            Button("Switch Branch") { store.restoreBranch(tabId: tabId, confirmed: true) }
        } message: { Text($0) }
    }
}
