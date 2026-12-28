import CometKit
import SwiftUI

extension EnvironmentValues {
    @Entry var lineDiffs = LineDiffs.outsideThread
    // Set where the steps' run has ended, such as a finished subagent, so a call with no result does not spin.
    @Entry var stepsEnded = false
}

private extension LineDiffs {
    nonisolated static let outsideThread = LineDiffs()
}

struct ToolStep: View {
    @Environment(\.lineDiffs) private var lineDiffs
    @Environment(\.stepsEnded) private var stepsEnded
    let id: String
    let summary: String
    let file: String?
    let edits: [TextEditItem]
    let result: ToolResult?
    let kind: String
    let label: String
    let hasDetail: Bool
    let open: (String) -> Binding<Bool?>

    var body: some View {
        let diff = edits.isEmpty ? LineDiff(edits: []) : lineDiffs.diff(id: id, edits: edits, path: file ?? summary)
        let failed = result.map { $0.isError && $0.stopped != true } ?? false
        StepLine(
            icon: failed ? "exclamationmark.triangle" : StepIcon.name(kind: kind),
            label: label.isEmpty ? summary : label,
            running: result == nil && !stepsEnded,
            failed: failed,
            hasDetail: hasDetail,
            trailing: diff.lines.isEmpty ? nil : AnyView(DiffCounts(additions: diff.additions, deletions: diff.deletions, size: 13)),
            initiallyOpen: !diff.lines.isEmpty,
            open: open(id)
        ) {
            if !diff.lines.isEmpty {
                EditDiff(path: file ?? summary, diff: diff, more: open(StepDetail.more(id)))
            } else {
                OutputBox(command: kind == "command" ? summary : nil, output: result?.output, failed: failed)
            }
        }
    }
}

struct DiffCounts: View {
    let additions: Int
    let deletions: Int
    var size: CGFloat = 13

    var body: some View {
        HStack(spacing: 6) {
            Text("+\(additions.formatted())").foregroundStyle(CometTheme.green)
            Text("−\(deletions.formatted())").foregroundStyle(CometTheme.red)
        }
        .cometFont(size, weight: .medium)
        .monospacedDigit()
        .fixedSize()
    }
}
