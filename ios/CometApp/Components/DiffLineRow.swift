import CometKit
import SwiftUI

// One line of a diff, edge to edge, with the added or removed tint and a bar on the left edge. A patch's lines show
// their number in a column as wide as the file's largest.
struct DiffLineRow: View {
    let line: DiffLine
    let numberWidth: CGFloat?
    var spans: [SyntaxSpan]?
    var commented = false

    var body: some View {
        HStack(spacing: 0) {
            if let numberWidth {
                Text(line.number.map(String.init) ?? "")
                    .foregroundStyle(CometTheme.fg3)
                    .fixedSize()
                    .frame(minWidth: numberWidth, alignment: .trailing)
                    .padding(.trailing, 10)
            }
            Text(mark)
                .foregroundStyle(tint ?? CometTheme.fg3)
                .frame(width: 14, alignment: .leading)
            Text(line.text.isEmpty ? " " : CodeText.line(line.text, spans: spans))
                .foregroundStyle(CometTheme.fg)
                .fixedSize()
        }
        .cometFont(ThreadMetrics.codeSize, design: .monospaced)
        .padding(.leading, numberWidth == nil ? ThreadMetrics.inset : 10)
        .padding(.trailing, ThreadMetrics.inset)
        .padding(.vertical, 2.5)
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
