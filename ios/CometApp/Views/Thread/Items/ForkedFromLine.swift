import CometKit
import SwiftUI

// Names the thread a fork came from, and opens it, as the Mac app's `forked_line` does.
struct ForkedFromLine: View {
    let store: CometStore
    let tab: TabInfo

    var body: some View {
        let source = store.forkSource(of: tab)
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.branch")
                .cometFont(13, weight: .medium)
                .foregroundStyle(CometTheme.fg3)
            Text("Forked from")
                .foregroundStyle(CometTheme.fg3)
                .fixedSize()
            if let source {
                Button(source.shownTitle) { store.openForkSource(of: tab) }
                    .buttonStyle(.plain)
                    .foregroundStyle(CometTheme.fg2)
                    .underline()
                    .lineLimit(1)
                    .hoverEffect(.highlight)
            } else {
                Text("another thread")
                    .foregroundStyle(CometTheme.fg2)
            }
        }
        .cometFont(ThreadMetrics.stepSize)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 5)
        .task(id: store.connectionState.isConnected) { store.loadForkSource(of: tab) }
    }
}
