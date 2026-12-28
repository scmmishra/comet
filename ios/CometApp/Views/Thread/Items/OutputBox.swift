import CometKit
import SwiftUI

struct OutputBox: View {
    let command: String?
    let output: String?
    let failed: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let command {
                FindableText(AttributedString(StepDetail.command(command)))
                    .findPlace(0)
                    .foregroundStyle(CometTheme.fg)
            }
            Group {
                if let output, !output.isEmpty {
                    FindableText(AttributedString(StepDetail.output(output))).findPlace(1)
                } else {
                    Text(output == nil ? "Running…" : "(no output)")
                }
            }
            .foregroundStyle(failed ? CometTheme.red : CometTheme.fg2)
        }
        .cometFont(12, design: .monospaced)
        .lineSpacing(6)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(CometTheme.code, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(CometTheme.separator, lineWidth: 0.5))
        .padding(.leading, 24)
        .padding(.bottom, 6)
    }
}
