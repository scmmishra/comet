import CometKit
import SwiftUI

struct QuestionCard: View {
    let agent: AgentId
    let questions: [Question]
    let onAnswer: ([String: String]?) -> Void

    @State private var draft = QuestionDraft()

    var body: some View {
        if questions.indices.contains(draft.index) {
            let question = questions[draft.index]
            DockCard(agent: agent, title: "\(agent.displayName) asks", counter: questions.count > 1 ? "\(draft.index + 1) of \(questions.count)" : nil) {
                Text(question.question)
                    .font(.system(size: 17, weight: .semibold))
                    .tracking(-0.34)
                    .foregroundStyle(CometTheme.fg)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 10)
                    .padding(.bottom, 4)
                ScrollView {
                    VStack(spacing: 8) {
                        ForEach(question.options, id: \.label) { option in
                            OptionRow(option: option, multiSelect: question.multiSelect, picked: draft.isPicked(question, option.label)) {
                                draft.pick(question, option.label)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: 300)
                .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    if draft.index > 0 {
                        Button("Back") { draft.back() }
                            .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 46, fill: true))
                    }
                    Button(draft.index + 1 < questions.count ? "Continue" : "Answer") {
                        if case .answers(let answers) = draft.advance(questions) { onAnswer(answers) }
                    }
                    .buttonStyle(CapsuleButtonStyle(height: 46, fill: true))
                    .disabled(draft.answer(of: question) == nil)
                }
                .padding(.top, 10)
                Button("Skip") { onAnswer(nil) }
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(CometTheme.fg2)
                    .buttonStyle(.plain)
                    .frame(maxWidth: .infinity)
                    .frame(height: 40)
                    .padding(.top, 6)
                    .padding(.bottom, -8)
            }
        }
    }
}

private struct OptionRow: View {
    let option: QuestionOption
    let multiSelect: Bool
    let picked: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                mark
                VStack(alignment: .leading, spacing: 1) {
                    Text(option.label)
                        .font(.system(size: 15.5))
                        .foregroundStyle(CometTheme.fg)
                    if let description = option.description, !description.isEmpty {
                        Text(description)
                            .font(.system(size: 13))
                            .foregroundStyle(CometTheme.fg2)
                    }
                }
                Spacer(minLength: 0)
            }
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(picked ? CometTheme.accent.opacity(0.15) : CometTheme.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay {
                if picked {
                    RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(CometTheme.accent, lineWidth: 1.5)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(picked ? .isSelected : [])
    }

    @ViewBuilder
    private var mark: some View {
        if multiSelect {
            Image(systemName: picked ? "checkmark.square.fill" : "square")
                .font(.system(size: 20))
                .foregroundStyle(picked ? CometTheme.accent : CometTheme.fg3)
        } else {
            Circle()
                .strokeBorder(picked ? CometTheme.accent : CometTheme.fg3, lineWidth: picked ? 6 : 1.5)
                .frame(width: 20, height: 20)
        }
    }
}
