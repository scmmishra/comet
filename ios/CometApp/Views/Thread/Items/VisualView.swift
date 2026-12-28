import CometKit
import SwiftUI

// What an agent shows with Comet's `show` tool. Without `onAction`, as in a subagent's steps, its buttons stay hidden.
struct VisualView: View {
    @Environment(\.parsedMarkdown) private var parsedMarkdown
    let id: String
    let title: String?
    let parts: [VisualPart]
    let onAction: ((String) -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title {
                FindableText(AttributedString(title))
                    .cometFont(ThreadMetrics.bodySize, weight: .medium)
                    .foregroundStyle(CometTheme.fg)
            }
            ForEach(Array(parts.enumerated()), id: \.offset) { index, part in
                switch part {
                case .markdown(let text):
                    ForEach(Array(parsedMarkdown.blocks(id: "\(id)#\(index)", text: text).enumerated()), id: \.offset) { place, block in
                        MarkdownBlockView(block: block).findPlace(index, place)
                    }
                case .actions(let options):
                    if let onAction {
                        WrapLayout(spacing: 6) {
                            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                                Button(option) { onAction(option) }
                                    .buttonStyle(MiniButtonStyle())
                            }
                        }
                    }
                case .unknown:
                    EmptyView()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
    }
}
