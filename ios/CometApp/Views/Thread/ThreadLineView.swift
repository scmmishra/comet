import CometKit
import SwiftUI

struct ThreadLineView: View {
    let line: ThreadLine
    @Binding var changesExpanded: Bool
    let onReview: (() -> Void)?
    let onToggle: () -> Void
    let onAction: (String) -> Void
    let onOpenImage: ([ImageAttachment], Int) -> Void

    var body: some View {
        content
            .padding(.leading, line.inGroup ? 21 : 0)
            .overlay(alignment: .leading) {
                if line.inGroup {
                    // Reaches into the stack's spacing, so the steps of a group share one unbroken rule.
                    Rectangle()
                        .fill(CometTheme.separator)
                        .frame(width: 1)
                        .padding(.vertical, -3)
                        .padding(.leading, 7.5)
                }
            }
            .opacity(line.summarized ? ThreadMetrics.summarizedOpacity : 1)
    }

    @ViewBuilder private var content: some View {
        switch line.content {
        case .item(let item):
            ThreadItemView(item: item, changesExpanded: $changesExpanded, onReview: onReview, onAction: onAction, onOpenImage: onOpenImage)
        case .fold(let label, let open):
            FoldLine(label: label, open: open, onToggle: onToggle)
        case .group(let label, let kind, let running, let thought, let open):
            GroupLine(label: label, kind: kind, running: running, thought: thought, open: open, onToggle: onToggle)
        case .working(let since, let stopping):
            WorkingLine(since: since, stopping: stopping)
        case .targets(let targets):
            OpenTargetButtons(targets: targets)
        }
    }
}
