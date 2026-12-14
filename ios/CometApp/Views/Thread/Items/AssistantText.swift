import CometKit
import SwiftUI

struct AssistantText: View {
    let text: String
    let stopped: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(MarkdownBlocks.parse(text).enumerated()), id: \.offset) { _, block in
                MarkdownBlockView(block: block)
            }
            if stopped {
                Text("Stopped")
                    .font(.system(size: 13))
                    .foregroundStyle(CometTheme.fg3)
                    .padding(.top, -4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
        }
    }
}
