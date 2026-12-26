import CometKit
import SwiftUI

// One request from the agent: what it wants to do, and the answers. `answer` is the one the user gave, which the card
// shows before it leaves.
struct PermissionCard: View {
    private static let commandHeight: CGFloat = 148
    // A slide the width of an iPad is a long way for a hand.
    private static let slideWidth: CGFloat = 420
    private static let settle = Animation.easeOut(duration: 0.16)
    private static let strike = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.22)

    let agent: AgentId
    let request: PermissionRequest
    let waiting: Int
    let answer: PermissionAnswer?
    let canSend: Bool
    let onAnswer: (PermissionAnswer) -> Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var approved: Bool { answer == .allow || answer == .allowSession }
    private var declined: Bool { answer != nil && !approved }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            command.padding(.top, 12)
            if let reason = request.reason {
                Text(reason)
                    .cometFont(15)
                    .foregroundStyle(CometTheme.fg2)
                    .padding(.top, 10)
            }
            VStack(spacing: 4) {
                SlideToApprove(approved: approved) { onAnswer(.allow) }
                    .opacity(declined ? 0.35 : 1)
                Button { _ = onAnswer(.decline) } label: {
                    Text("Decline")
                        .cometFont(16, weight: .medium)
                        .foregroundStyle(CometTheme.fg2)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressScale())
                .opacity(approved ? 0 : 1)
            }
            .animation(Self.settle, value: answer)
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.45)
            .frame(maxWidth: Self.slideWidth)
            .frame(maxWidth: .infinity)
            .padding(.top, 16)
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 8)
        .allowsHitTesting(answer == nil)
        .sensoryFeedback(.impact(weight: .medium), trigger: declined) { _, now in now }
    }

    private var header: some View {
        HStack(spacing: 10) {
            AgentTile(agent: agent, size: 24)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(request.title)
                    .cometFont(16, weight: .semibold)
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                if waiting > 1 {
                    Text("1 of \(waiting)")
                        .cometFont(15)
                        .monospacedDigit()
                        .foregroundStyle(CometTheme.fg3)
                        .fixedSize()
                }
            }
            Spacer(minLength: 0)
            Menu {
                if request.allowSession {
                    Button("Always Allow This Session", systemImage: "checkmark.circle") { _ = onAnswer(.allowSession) }
                }
                Button("Cancel and Stop the Turn", systemImage: "stop.circle", role: .destructive) { _ = onAnswer(.cancel) }
            } label: {
                Image(systemName: "ellipsis")
                    .cometFont(15, weight: .semibold)
                    .foregroundStyle(CometTheme.fg2)
                    .frame(width: 32, height: 32)
                    .background(CometTheme.fill, in: Circle())
                    .padding(6)
                    .contentShape(Circle())
            }
            .accessibilityLabel("More answers")
            .disabled(!canSend)
            .padding(-6)
        }
        .accessibilityElement(children: .contain)
    }

    private var command: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return ScrollView {
            Text(request.detail)
                .cometFont(14, design: .monospaced)
                .lineSpacing(4)
                .foregroundStyle(declined ? CometTheme.fg2 : CometTheme.fg)
                .overlayPreferenceValue(Text.LayoutKey.self) { layouts in
                    GeometryReader { geometry in
                        // One line is struck through. More lines only dim, since a line through each would hide them.
                        if let text = layouts.first, text.layout.count == 1 {
                            let line = text.layout[0].typographicBounds.rect, origin = geometry[text.origin]
                            Rectangle()
                                .fill(CometTheme.fg2)
                                .frame(width: declined ? line.width : 0, height: 1)
                                .offset(x: origin.x + line.minX, y: origin.y + line.midY)
                        }
                    }
                }
                .animation(reduceMotion ? nil : Self.strike, value: declined)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 13)
                .padding(.vertical, 11)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.visible)
        .scrollIndicatorsFlash(onAppear: true)
        .frame(maxHeight: Self.commandHeight)
        .fixedSize(horizontal: false, vertical: true)
        .background(CometTheme.code, in: shape)
        .clipShape(shape)
        .overlay(shape.strokeBorder(CometTheme.separator, lineWidth: 0.5))
    }
}
