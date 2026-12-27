import CometKit
import SwiftUI

// Asks before a rewind, since the agent forgets what followed. The files stay as they are unless the user says so.
struct RewindSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: CometStore
    let tabId: String
    let messageId: String

    @State private var restoreFiles = false
    @State private var height: CGFloat = 320

    var body: some View {
        ScrollView {
            if let question = store.rewindQuestion(tabId: tabId, messageId: messageId) {
                content(question)
                    .padding(.horizontal, 20)
                    .padding(.top, 28)
                    .padding(.bottom, 20)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(CometTheme.sheet)
        .presentationDetents([.height(height)])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
    }

    private func content(_ question: RewindQuestion) -> some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Rewind to this message?")
                    .cometFont(20, weight: .semibold)
                    .tracking(-0.35)
                    .foregroundStyle(CometTheme.fg)
                    .accessibilityAddTraits(.isHeader)
                detail(question.explanation, size: 15)
            }
            if !question.stops.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    detail("These stop too:", size: 15)
                    ForEach(question.stops.indices, id: \.self) { index in
                        Text(question.stops[index].oneLine)
                            .cometFont(15)
                            .foregroundStyle(CometTheme.fg)
                            .lineLimit(1)
                    }
                }
            }
            if let restore = question.restore {
                SheetGroup {
                    Toggle(isOn: $restoreFiles) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(restore.label)
                                .cometFont(16)
                                .foregroundStyle(CometTheme.fg)
                            detail(restore.detail, size: 13.5)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
            }
            HStack(spacing: 10) {
                Button("Cancel") { dismiss() }
                    .buttonStyle(CapsuleButtonStyle(kind: .secondary, fill: true))
                Button("Rewind") {
                    store.rewindThread(tabId: tabId, to: messageId, restoreFiles: restoreFiles)
                    dismiss()
                }
                .buttonStyle(CapsuleButtonStyle(fill: true))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func detail(_ text: String, size: CGFloat) -> some View {
        Text(text)
            .cometFont(size)
            .foregroundStyle(CometTheme.fg2)
            .fixedSize(horizontal: false, vertical: true)
    }
}
