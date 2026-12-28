import CometKit
import SwiftUI

struct ThreadItemView: View {
    let item: ThreadItem
    // What is open in the item, by its key in `TabSessionState.open`.
    let open: (String) -> Binding<Bool?>
    let onReview: (() -> Void)?
    let onAction: ((String) -> Void)?
    let onOpenImage: ([ImageAttachment], Int) -> Void

    var body: some View {
        switch item {
        case .user(let id, let text, let images, _, let steered, let waiting, _):
            UserMessage(id: id, text: text, images: images, steered: steered == true, waiting: waiting == true) { onOpenImage(images, $0) }
        case .selfStarted(_, let text, _):
            SelfStartedLine(text: text)
        case .taskReport(_, let text):
            NoticeLine(text: text, warning: false)
        case .text(let id, let text, _, _, let interrupted):
            AssistantText(id: id, text: text, interrupted: interrupted)
        case .thinking(let id, let text, _, let label):
            StepLine(icon: StepIcon.name(kind: "thought"), label: label, running: false, failed: false, hasDetail: item.hasDetail, open: open(id)) {
                if let text, !text.isEmpty { ThoughtText(text: text) }
            }
        case .tool(let id, _, let summary, let file, let edits, let result, let kind, let label, _):
            VStack(alignment: .leading, spacing: 0) {
                ToolStep(id: id, summary: summary, file: file, edits: edits ?? [], result: result, kind: kind, label: label, hasDetail: item.hasDetail, open: open)
                if let opened = item.opened { OpenTargetButtons(targets: [opened]) }
            }
        case .permission(_, _, let tool, _, let detail, _, _, let answered):
            if answered == true {
                AnsweredLine(verb: "Answered", detail: detail.isEmpty ? tool : detail)
            }
        case .question(_, _, let questions, let answered):
            if answered == true {
                AnsweredLine(verb: "Answered", detail: questions.map(\.question).joined(separator: " "))
            }
        case .compaction(_, let status, let preTokens, let postTokens, let error):
            CompactionView(status: status, preTokens: preTokens, postTokens: postTokens, error: error)
        case .error(_, let message):
            ErrorBlock(message: message)
        case .notice(_, let text, let warning, _):
            NoticeLine(text: text, warning: warning)
        case .handoff(_, let fromAgent, let fromModel, let toAgent, let toModel):
            HandoffDivider(from: fromAgent, fromModel: fromModel, to: toAgent, toModel: toModel)
        case .changes(let id, let files):
            if !files.isEmpty { ChangesCard(files: files, open: open(id), onReview: onReview) }
        case .visual(let id, let title, let parts):
            VisualView(id: id, title: title, parts: parts, onAction: onAction)
        case .result, .unknown:
            EmptyView()
        }
    }
}
