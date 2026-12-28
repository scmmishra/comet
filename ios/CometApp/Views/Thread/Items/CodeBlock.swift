import SwiftUI

struct CodeBlock: View {
    let language: String?
    let code: String

    var body: some View {
        EdgeBlock {
            CodeBlockHeader(label: language ?? "", copying: code)
        } content: {
            OverflowFade {
                FindableText(CodeText.block(code, language: language))
                    .cometFont(ThreadMetrics.codeSize, design: .monospaced)
                    .lineSpacing(7.5)
                    .foregroundStyle(CometTheme.fg)
                    .textSelection(.enabled)
                    .fixedSize()
                    .padding(.horizontal, ThreadMetrics.inset)
                    .padding(.bottom, 12)
            }
        }
        .padding(.vertical, 2)
    }
}

// The language, or what the block shows, and a button that copies the block's source.
struct CodeBlockHeader: View {
    let label: String
    let copying: String
    @State private var copied = false

    var body: some View {
        HStack(spacing: 8) {
            Text(label)
                .cometFont(12, design: .monospaced)
                .foregroundStyle(CometTheme.fg3)
            Spacer()
            Button {
                UIPasteboard.general.string = copying
                copied = true
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 14))
                    .foregroundStyle(CometTheme.fg3)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel(copied ? "Copied" : "Copy Code")
            .task(id: copied) {
                guard copied else { return }
                try? await Task.sleep(for: .seconds(1.5))
                copied = false
            }
        }
        .padding(.leading, ThreadMetrics.inset)
        .padding(.trailing, 6)
        .frame(minHeight: 36)
    }
}
