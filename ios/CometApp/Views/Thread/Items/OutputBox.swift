import SwiftUI

struct OutputBox: View {
    private static let lineLimit = 12

    let command: String?
    let output: String?
    let failed: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let command {
                Text("$ \(command)")
                    .foregroundStyle(CometTheme.fg)
            }
            Text(shown)
                .foregroundStyle(failed ? CometTheme.red : CometTheme.fg2)
        }
        .font(.system(size: 12, design: .monospaced))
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

    // Long output shows its last lines, which hold the result.
    private var shown: String {
        guard let output else { return "Running…" }
        if output.isEmpty { return "(no output)" }
        let lines = output.split(separator: "\n", omittingEmptySubsequences: false)
        return lines.count > Self.lineLimit ? "…\n" + lines.suffix(Self.lineLimit).joined(separator: "\n") : output
    }
}
