import SwiftUI

struct CodeBlock: View {
    let language: String?
    let code: String
    @State private var copied = false

    var body: some View {
        EdgeBlock {
            HStack(spacing: 8) {
                Text(language ?? "")
                    .cometFont(12, design: .monospaced)
                    .foregroundStyle(CometTheme.fg3)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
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
        } content: {
            OverflowFade {
                Text(code)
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
