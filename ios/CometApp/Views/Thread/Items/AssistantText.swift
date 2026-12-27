import CometKit
import SwiftUI

extension EnvironmentValues {
    @Entry var parsedMarkdown = ParsedMarkdown.outsideThread
}

private extension ParsedMarkdown {
    nonisolated static let outsideThread = ParsedMarkdown()
}

struct AssistantText: View {
    @Environment(\.parsedMarkdown) private var parsedMarkdown
    let id: String
    let text: String
    let interrupted: Interruption?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(parsedMarkdown.blocks(id: id, text: text).enumerated()), id: \.offset) { index, block in
                MarkdownBlockView(block: block).findPlace(index)
            }
            if let interrupted {
                Text(interrupted.words)
                    .cometFont(13)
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
