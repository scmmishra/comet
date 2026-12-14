import CometKit
import SwiftUI

struct ThreadItemView: View {
    @Environment(\.colorScheme) private var scheme
    let item: ThreadItem
    let onAnswerPermission: (String, PermissionAnswer) -> Void
    let onAnswerQuestion: (String, [String: String]?) -> Void

    @State private var expanded = false
    @State private var copied = false

    var body: some View {
        switch item {
        case .user(_, let text, _, let steered, _):
            VStack(alignment: .trailing, spacing: 4) {
                if steered == true {
                    Text("Steered")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(CometTheme.fg3(scheme))
                }
                Text(text)
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg(scheme))
                    .padding(.horizontal, 15)
                    .padding(.vertical, 11)
                    .background(CometTheme.userBubble(scheme), in: RoundedRectangle(cornerRadius: 19, style: .continuous))
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 48)

        case .text(_, let text, let done, _, let interrupted):
            AssistantMarkdownView(text: text, interrupted: interrupted == true, showCopy: done, copied: $copied)

        case .thinking(_, let text, _, let label):
            DisclosureRow(icon: "sparkles", label: label, expandable: text?.isEmpty == false, expanded: $expanded) {
                if let text, !text.isEmpty {
                    Text(text)
                        .font(.system(size: 13))
                        .foregroundStyle(CometTheme.fg2(scheme))
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(CometTheme.codeBg(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }

        case .tool(_, let name, let summary, let file, let edits, let result, let kind, let label):
            let title = label.isEmpty ? (summary.isEmpty ? name : "\(name) · \(summary)") : label
            let hasDetails = (edits?.isEmpty == false) || (result?.output.isEmpty == false)
            let iconName = kind == "command" ? "terminal" : kind == "edit" ? "pencil" : kind == "read" ? "doc.text" : "wrench"

            DisclosureRow(icon: iconName, label: title, expandable: hasDetails, expanded: $expanded) {
                VStack(alignment: .leading, spacing: 6) {
                    if let file, !file.isEmpty {
                        Text(file)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(CometTheme.fg3(scheme))
                    }
                    if let edits {
                        ForEach(Array(edits.enumerated()), id: \.offset) { _, edit in
                            VStack(alignment: .leading, spacing: 2) {
                                if !edit.before.isEmpty {
                                    Text("- \(edit.before)")
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(CometTheme.red)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(CometTheme.delBg)
                                }
                                if !edit.after.isEmpty {
                                    Text("+ \(edit.after)")
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(CometTheme.green)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(CometTheme.addBg)
                                }
                            }
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }
                    }
                    if let result, !result.output.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(result.output)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(result.isError ? CometTheme.red : CometTheme.fg2(scheme))
                        }
                        .padding(10)
                        .background(CometTheme.codeBg(scheme), in: RoundedRectangle(cornerRadius: 10))
                    }
                }
            }

        case .permission(_, let requestId, let tool, _, let detail, let reason, let allowSession, let answered):
            PermissionCard(
                tool: tool,
                detail: detail,
                reason: reason,
                allowSession: allowSession,
                answered: answered == true,
                onAnswer: { answer in onAnswerPermission(requestId, answer) }
            )

        case .question(_, let requestId, let questions, let answered):
            QuestionCard(
                questions: questions,
                answered: answered == true,
                onSubmit: { answers in onAnswerQuestion(requestId, answers) }
            )

        case .compaction(_, let status, _, _, let error):
            HStack(spacing: 8) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 12))
                Text(error ?? (status == "running" ? "Compacting context…" : "Compacted context"))
                    .font(.system(size: 12.5))
            }
            .foregroundStyle(CometTheme.fg3(scheme))

        case .error(_, let message):
            Text(message)
                .font(.system(size: 13.5))
                .foregroundStyle(CometTheme.red)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(CometTheme.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))

        case .notice(_, let text, let warning, _):
            Text(text)
                .font(.system(size: 13))
                .foregroundStyle(warning ? CometTheme.amber : CometTheme.fg2(scheme))
                .padding(.vertical, 4)

        case .handoff(_, let fromAgent, _, let toAgent, _):
            Text("Handed off from \(fromAgent.displayName) to \(toAgent.displayName)")
                .font(.system(size: 12.5))
                .foregroundStyle(CometTheme.fg3(scheme))

        case .changes(_, let files):
            if !files.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(files.count) changed files")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(CometTheme.fg2(scheme))
                    ForEach(files.prefix(6)) { file in
                        HStack {
                            Text(file.path)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(CometTheme.fg(scheme))
                                .lineLimit(1)
                            Spacer()
                            Text("+\(file.additions) -\(file.deletions)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(CometTheme.fg3(scheme))
                        }
                    }
                }
                .padding(12)
                .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 14))
            }

        case .result, .unknown:
            EmptyView()
        }
    }
}

private struct AssistantMarkdownView: View {
    @Environment(\.colorScheme) private var scheme
    let text: String
    let interrupted: Bool
    let showCopy: Bool
    @Binding var copied: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(splitCodeBlocks(text).enumerated()), id: \.offset) { _, segment in
                if segment.isCode {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(segment.content)
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(CometTheme.fg(scheme))
                            .textSelection(.enabled)
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                    .background(CometTheme.codeBg(scheme))
                    .overlay(alignment: .top) { Rectangle().fill(CometTheme.hairline(scheme)).frame(height: 0.5) }
                    .overlay(alignment: .bottom) { Rectangle().fill(CometTheme.hairline(scheme)).frame(height: 0.5) }
                    .padding(.horizontal, -18)
                } else {
                    if let attr = try? AttributedString(markdown: segment.content, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
                        Text(attr)
                            .font(.system(size: 15))
                            .foregroundStyle(CometTheme.fg(scheme))
                            .lineSpacing(3.5)
                            .textSelection(.enabled)
                    } else {
                        Text(segment.content)
                            .font(.system(size: 15))
                            .foregroundStyle(CometTheme.fg(scheme))
                            .lineSpacing(3.5)
                            .textSelection(.enabled)
                    }
                }
            }

            if interrupted {
                Text("Interrupted")
                    .font(.system(size: 11.5))
                    .foregroundStyle(CometTheme.fg3(scheme))
            }

            if showCopy && !text.isEmpty {
                Button {
                    UIPasteboard.general.string = text
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 12.5))
                        .foregroundStyle(CometTheme.fg3(scheme))
                }
                .buttonStyle(.plain)
            }
        }
    }

    private struct Segment {
        let isCode: Bool
        let content: String
    }

    private func splitCodeBlocks(_ raw: String) -> [Segment] {
        var result: [Segment] = []
        let lines = raw.components(separatedBy: "\n")
        var current: [String] = []
        var inCode = false

        for line in lines {
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                let joined = current.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if !joined.isEmpty {
                    result.append(Segment(isCode: inCode, content: joined))
                }
                current = []
                inCode.toggle()
            } else {
                current.append(line)
            }
        }
        let tail = current.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty {
            result.append(Segment(isCode: inCode, content: tail))
        }
        return result
    }
}

private struct DisclosureRow<Content: View>: View {
    @Environment(\.colorScheme) private var scheme
    let icon: String
    let label: String
    let expandable: Bool
    @Binding var expanded: Bool
    @ViewBuilder let detail: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                if expandable {
                    withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() }
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: icon)
                        .font(.system(size: 12.5))
                    Text(label)
                        .font(.system(size: 13))
                        .lineLimit(1)
                    if expandable {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                    }
                }
                .foregroundStyle(CometTheme.fg2(scheme))
            }
            .buttonStyle(.plain)

            if expanded {
                detail()
            }
        }
    }
}

private struct PermissionCard: View {
    @Environment(\.colorScheme) private var scheme
    let tool: String
    let detail: String
    let reason: String?
    let allowSession: Bool
    let answered: Bool
    let onAnswer: (PermissionAnswer) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "terminal")
                    .font(.system(size: 12.5))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .padding(.top, 2)
                Text(detail.isEmpty ? tool : detail)
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(CometTheme.fg(scheme))
                    .textSelection(.enabled)
            }

            if let reason, !reason.isEmpty {
                Text(reason)
                    .font(.system(size: 12.5))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .padding(.leading, 22)
            }

            HStack {
                HStack(spacing: 6) {
                    Image(systemName: answered ? "checkmark.circle" : "lock")
                        .font(.system(size: 12))
                    Text(answered ? "Answered" : "Waiting for approval")
                        .font(.system(size: 12.5, weight: .medium))
                }
                .foregroundStyle(answered ? CometTheme.fg3(scheme) : CometTheme.amber)

                Spacer()

                if !answered {
                    HStack(spacing: 8) {
                        Button("Decline") { onAnswer(.decline) }
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(CometTheme.fg2(scheme))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .buttonStyle(.plain)

                        if allowSession {
                            Button("Always") { onAnswer(.allowSession) }
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(CometTheme.fg(scheme))
                                .padding(.horizontal, 11)
                                .padding(.vertical, 6)
                                .background(CometTheme.raised(scheme), in: Capsule())
                                .buttonStyle(.plain)
                        }

                        Button("Approve") { onAnswer(.allow) }
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(scheme == .dark ? Color(hex: 0x08090A) : .white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 6)
                            .background(CometTheme.fg(scheme), in: Capsule())
                            .buttonStyle(.plain)
                    }
                }
            }
            .padding(.top, 4)
        }
        .padding(14)
        .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(CometTheme.hairline(scheme), lineWidth: 0.5))
    }
}

private struct QuestionCard: View {
    @Environment(\.colorScheme) private var scheme
    let questions: [Question]
    let answered: Bool
    let onSubmit: ([String: String]?) -> Void

    @State private var selections: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(questions, id: \.stableId) { q in
                VStack(alignment: .leading, spacing: 6) {
                    Text(q.question)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CometTheme.fg(scheme))

                    ForEach(q.options, id: \.label) { opt in
                        let selected = selections[q.stableId] == opt.label
                        Button {
                            if !answered {
                                selections[q.stableId] = opt.label
                            }
                        } label: {
                            HStack {
                                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(selected ? CometTheme.cometBlue : CometTheme.fg3(scheme))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(opt.label)
                                        .font(.system(size: 13.5, weight: .medium))
                                        .foregroundStyle(CometTheme.fg(scheme))
                                    if let desc = opt.description, !desc.isEmpty {
                                        Text(desc)
                                            .font(.system(size: 12))
                                            .foregroundStyle(CometTheme.fg2(scheme))
                                    }
                                }
                                Spacer()
                            }
                            .padding(10)
                            .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if !answered {
                HStack {
                    Button("Skip") { onSubmit(nil) }
                        .font(.system(size: 13))
                        .foregroundStyle(CometTheme.fg2(scheme))
                        .buttonStyle(.plain)
                    Spacer()
                    Button("Submit") { onSubmit(selections) }
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(scheme == .dark ? Color(hex: 0x08090A) : .white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(CometTheme.fg(scheme), in: Capsule())
                        .buttonStyle(.plain)
                }
            }
        }
        .padding(14)
        .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(CometTheme.hairline(scheme), lineWidth: 0.5))
    }
}
