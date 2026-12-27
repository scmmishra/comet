import CometKit
import SwiftUI

extension EnvironmentValues {
    // The names of the skills the thread's agent runs, so a sent message marks one wherever it sits.
    @Entry var skillNames: Set<String> = []
}

struct UserMessage: View {
    @Environment(\.skillNames) private var skillNames
    @Environment(\.messageMenu) private var menu
    @Environment(\.wideLayout) private var wide
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let id: String
    let text: String
    let images: [ImageAttachment]
    let steered: Bool
    var waiting: Bool = false
    let onOpenImage: (Int) -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            if steered || waiting {
                Text(waiting ? "Waiting to steer" : "Steered")
                    .cometFont(12)
                    .foregroundStyle(CometTheme.fg3)
            }
            if !images.isEmpty {
                MessageImages(id: id, images: images, onOpen: onOpenImage)
                    // A message with words has the menu on its bubble.
                    .contextMenu { if text.isEmpty { MessageMenu(id: id, text: text, context: menu) } }
            }
            if !text.isEmpty {
                bubble
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.top, 6)
        .padding(.bottom, 6)
    }

    @ViewBuilder
    private var bubble: some View {
        if let width = ThreadColumn(wide: wide).bubbleWidth {
            bubbleText.frame(maxWidth: width, alignment: .trailing)
        } else {
            bubbleText
                .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.82 }
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var bubbleText: some View {
        FindableText(marked)
            .cometFont(ThreadMetrics.bodySize)
            .tracking(ThreadMetrics.bodyTracking)
            .lineSpacing(3)
            .foregroundStyle(CometTheme.fg)
            .textSelection(.enabled)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(CometTheme.bubble, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .contextMenu { MessageMenu(id: id, text: text, context: menu) }
    }

    private var marked: AttributedString {
        var result = AttributedString(text)
        for range in ComposerDraft.marks(in: text, skills: skillNames) {
            guard let swiftRange = Range(range, in: text),
                  let lower = AttributedString.Index(swiftRange.lowerBound, within: result),
                  let upper = AttributedString.Index(swiftRange.upperBound, within: result)
            else { continue }
            result[lower..<upper].foregroundColor = CometTheme.accent
            result[lower..<upper].font = .comet(ThreadMetrics.bodySize, weight: .medium, at: dynamicTypeSize)
        }
        return result
    }
}
