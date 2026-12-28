import CometKit
import SwiftUI

// One quiet line for a thought or a tool call. A tap opens its detail, when it has one.
struct StepLine<Detail: View>: View {
    let icon: String
    let label: String
    let running: Bool
    let failed: Bool
    let hasDetail: Bool
    var trailing: AnyView?
    var initiallyOpen = false
    @Binding var open: Bool?
    @ViewBuilder let detail: Detail

    private var isOpen: Bool { open ?? initiallyOpen }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { open = !isOpen }
            } label: {
                StepHead(icon: icon, label: label, running: running, failed: failed, open: hasDetail ? isOpen : nil, trailing: trailing)
            }
            .buttonStyle(.plain)
            .disabled(!hasDetail)
            if isOpen && hasDetail {
                detail
            }
        }
    }
}

struct ThoughtText: View {
    let text: String

    var body: some View {
        FindableText(AttributedString(text))
            .findPlace(0)
            .cometFont(14)
            .lineSpacing(3)
            .foregroundStyle(CometTheme.fg2)
            .textSelection(.enabled)
            .padding(.leading, 24)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
