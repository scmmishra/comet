import CometKit
import SwiftUI

// Dividers part the root subagents only. One and those it started read as one unit, held by a guide under its tile.
struct SubagentTree<Row: View>: View {
    let nodes: [SubagentNode]
    let row: (SubagentNode) -> Row

    var body: some View {
        ForEach(nodes) { node in
            if node.level == 0, node.id != nodes.first?.id { SheetDivider() }
            row(node)
            if !node.children.isEmpty {
                VStack(spacing: 0) { SubagentTree(nodes: node.children, row: row) }
                    .background(alignment: .leading) {
                        if node.indents {
                            Rectangle()
                                .fill(CometTheme.fill2)
                                .frame(width: 1)
                                .padding(.leading, SubagentMetrics.inset(node.level) + SubagentMetrics.tile / 2)
                                .padding(.top, -8)
                                .padding(.bottom, 22)
                        }
                    }
            }
        }
    }
}

enum SubagentMetrics {
    static let tile: CGFloat = 30

    static func inset(_ level: Int) -> CGFloat { 16 + CGFloat(level) * 22 }
}
