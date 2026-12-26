import CometKit
import SwiftUI

struct QuestionCard: View {
    let agent: AgentId
    let questions: [Question]
    @Binding var draft: QuestionDraft
    var canSend: Bool = true
    let onAnswer: ([String: String]?) -> Void

    @FocusState private var customFocused: Bool

    var body: some View {
        if questions.indices.contains(draft.index) {
            let question = questions[draft.index]
            let customText = Binding(
                get: { draft.customText(for: question) },
                set: { draft.setCustomText($0, for: question) }
            )
            let hasCustom = !draft.customText(for: question).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            DockCard(agent: agent, title: "\(agent.displayName) asks", counter: questions.count > 1 ? "\(draft.index + 1) of \(questions.count)" : nil) {
                Text(question.question)
                    .cometFont(17, weight: .semibold)
                    .tracking(-0.34)
                    .foregroundStyle(CometTheme.fg)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 10)
                    .padding(.bottom, 4)
                ScrollView {
                    VStack(spacing: 8) {
                        ForEach(question.options, id: \.label) { option in
                            OptionRow(option: option, multiSelect: question.multiSelect, picked: draft.isPicked(question, option.label)) {
                                customFocused = false
                                draft.pick(question, option.label)
                            }
                        }
                        HStack(alignment: .center, spacing: 12) {
                            Image(systemName: "pencil")
                                .font(.system(size: 16))
                                .foregroundStyle(hasCustom ? CometTheme.accent : CometTheme.fg3)
                                .frame(width: 20)
                                .accessibilityHidden(true)
                            TextField("Type your own answer", text: customText, axis: .vertical)
                                .cometFont(15.5)
                                .foregroundStyle(CometTheme.fg)
                                .tint(CometTheme.accent)
                                .lineLimit(1...4)
                                .focused($customFocused)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .background(hasCustom ? CometTheme.accent.opacity(0.15) : CometTheme.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay {
                            if hasCustom {
                                RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(CometTheme.accent, lineWidth: 1.5)
                            }
                        }
                        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .onTapGesture { customFocused = true }
                    }
                    .padding(.vertical, 4)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: 300)
                .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    if draft.index > 0 {
                        Button("Back") {
                            customFocused = false
                            draft.back()
                        }
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 46, fill: true))
                    }
                    Button(draft.index + 1 < questions.count ? "Continue" : "Answer") {
                        customFocused = false
                        if case .answers(let answers) = draft.advance(questions) { onAnswer(answers) }
                    }
                    .buttonStyle(CapsuleButtonStyle(height: 46, fill: true))
                    .disabled(draft.answer(of: question) == nil || (draft.index + 1 == questions.count && !canSend))
                }
                .padding(.top, 10)
                Button("Skip") {
                    customFocused = false
                    onAnswer(nil)
                }
                    .cometFont(15, weight: .medium)
                    .foregroundStyle(canSend ? CometTheme.fg2 : CometTheme.fg3)
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 40)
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
                        .cometFont(15.5)
                        .foregroundStyle(CometTheme.fg)
                    if let description = option.description, !description.isEmpty {
                        Text(description)
                            .cometFont(13)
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
