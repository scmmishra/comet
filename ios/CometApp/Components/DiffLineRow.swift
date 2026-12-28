import CometKit
import SwiftUI

// One line of a diff, edge to edge, with the added or removed tint and a bar on the left edge. A patch's lines show
// their number in a column as wide as the file's largest.
struct DiffLineRow: View {
    private static let vertical: CGFloat = 2.5
    private static let leading: CGFloat = 10
    private static let numberGap: CGFloat = 10
    private static let markWidth: CGFloat = 14

    let line: DiffLine
    let numberWidth: CGFloat?
    var spans: [SyntaxSpan]?
    var commented = false

    nonisolated static func numberWidth(for lines: some Sequence<DiffLine>) -> CGFloat {
        CGFloat(String(lines.lazy.compactMap(\.number).max() ?? 0).count) * 7.6
    }

    // For a lazy stack, which does not know the rows it has not laid out. `longest` is in cells.
    static func size(longest: Int, numberWidth: CGFloat, at size: DynamicTypeSize) -> CGSize {
        CGSize(
            width: leading + numberWidth + numberGap + markWidth + CGFloat(longest + 1) * CodeText.digit(at: size) + ThreadMetrics.inset,
            height: CodeText.font(at: size).lineHeight.rounded(.up) + vertical * 2
        )
    }

    var body: some View {
        HStack(spacing: 0) {
            if let numberWidth {
                Text(line.number.map(String.init) ?? "")
                    .foregroundStyle(CometTheme.fg3)
                    .fixedSize()
                    .frame(minWidth: numberWidth, alignment: .trailing)
                    .padding(.trailing, Self.numberGap)
            }
            Text(mark)
                .foregroundStyle(tint ?? CometTheme.fg3)
                .frame(width: Self.markWidth, alignment: .leading)
            FindableText(line.text.isEmpty ? " " : CodeText.line(line.text, spans: spans))
                .foregroundStyle(CometTheme.fg)
                .fixedSize()
        }
        .cometFont(ThreadMetrics.codeSize, design: .monospaced)
        .padding(.leading, numberWidth == nil ? ThreadMetrics.inset : Self.leading)
        .padding(.trailing, ThreadMetrics.inset)
        .padding(.vertical, Self.vertical)
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .background(background)
        .overlay(alignment: .leading) {
            if let tint { Rectangle().fill(tint).frame(width: 3) }
        }
        .overlay { if commented { CometTheme.accent.opacity(0.14).allowsHitTesting(false) } }
    }

    private var mark: String {
        switch line.kind {
        case .add: "+"
        case .del: "−"
        case .same: " "
        }
    }

    private var tint: Color? {
        switch line.kind {
        case .add: CometTheme.green
        case .del: CometTheme.red
        case .same: nil
        }
    }

    private var background: Color {
        switch line.kind {
        case .add: CometTheme.addBg
        case .del: CometTheme.delBg
        case .same: .clear
        }
    }
}
