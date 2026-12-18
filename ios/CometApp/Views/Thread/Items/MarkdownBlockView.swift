import CometKit
import SwiftUI

struct MarkdownBlockView: View {
    let block: MarkdownBlock

    var body: some View {
        switch block {
        case .paragraph(let text):
            BodyText(text: text)
        case .heading(let level, let text):
            BodyText(text: text, size: level <= 2 ? 18 : 16.5, weight: .semibold)
                .padding(.top, 4)
        case .list(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.ordinal.map { "\($0)." } ?? "•")
                            .cometFont(ThreadMetrics.bodySize)
                            .monospacedDigit()
                            .foregroundStyle(CometTheme.fg3)
                            .frame(minWidth: 12, alignment: .leading)
                        BodyText(text: item.text)
                    }
                    .padding(.leading, 6 + CGFloat(item.depth) * 18)
                }
            }
        case .code(let language, let text) where language?.lowercased() == "mermaid":
            MermaidBlock(source: text)
        case .code(let language, let text):
            CodeBlock(language: language, code: text)
        case .table(let header, let rows):
            MarkdownTable(header: header, rows: rows)
        case .quote(let text):
            BodyText(text: text)
                .foregroundStyle(CometTheme.fg2)
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Capsule().fill(CometTheme.fill2).frame(width: 3)
                }
        case .rule:
            Hairline().padding(.vertical, 6)
        }
    }
}

// Reply text, with inline code drawn as a small monospaced chip.
struct BodyText: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let text: AttributedString
    var size: CGFloat = ThreadMetrics.bodySize
    var weight: Font.Weight = .regular

    var body: some View {
        Text(styled)
            .cometFont(size, weight: weight)
            .tracking(ThreadMetrics.bodyTracking)
            .lineSpacing(ThreadMetrics.bodyLineSpacing)
            .foregroundStyle(CometTheme.fg)
            .tint(CometTheme.accent)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var styled: AttributedString {
        var result = text
        for run in result.runs where run.inlinePresentationIntent?.contains(.code) == true {
            result[run.range].font = .comet(size - 2.5, design: .monospaced, at: dynamicTypeSize)
            result[run.range].backgroundColor = CometTheme.fill
        }
        return result
    }
}
