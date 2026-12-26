import CometKit
import SwiftUI

struct PermissionCard: View {
    let agent: AgentId
    let kind: String
    let tool: String
    let detail: String
    let reason: String?
    let allowSession: Bool
    var canSend: Bool = true
    let onAnswer: (PermissionAnswer) -> Void

    var body: some View {
        DockCard(agent: agent, title: "\(agent.displayName) \(ask)") {
            ScrollView {
                Text(detail.isEmpty ? tool : detail)
                    .cometFont(13, design: .monospaced)
                    .lineSpacing(4)
                    .foregroundStyle(CometTheme.fg)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollIndicators(.visible)
            .frame(maxHeight: 160)
            .fixedSize(horizontal: false, vertical: true)
            .background(CometTheme.code, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(CometTheme.separator, lineWidth: 0.5))
            .padding(.top, 12)
            if let reason, !reason.isEmpty {
                Text(reason)
                    .cometFont(14)
                    .lineSpacing(2)
                    .foregroundStyle(CometTheme.fg2)
                    .padding(.top, 10)
            }
            HStack(spacing: 8) {
                Button("Deny") { onAnswer(.decline) }
                    .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 46, fill: true))
                Button("Allow") { onAnswer(.allow) }
                    .buttonStyle(CapsuleButtonStyle(height: 46, fill: true))
            }
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.45)
            .padding(.top, 14)
            if allowSession {
                Button("Allow for This Session") { onAnswer(.allowSession) }
                    .cometFont(15, weight: .medium)
                    .foregroundStyle(canSend ? CometTheme.accent : CometTheme.fg3)
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 40)
                    .padding(.top, 6)
            }
            Button("Cancel and Stop", role: .destructive) { onAnswer(.cancel) }
                .cometFont(15, weight: .medium)
                .foregroundStyle(canSend ? CometTheme.red : CometTheme.fg3)
                .buttonStyle(.plain)
                .disabled(!canSend)
                .frame(maxWidth: .infinity)
                .frame(minHeight: 40)
                .padding(.top, allowSession ? 0 : 6)
                .padding(.bottom, -8)
        }
    }

    private var ask: String {
        switch kind {
        case "command": "wants to run a command"
        case "file-change": "wants to change a file"
        case "file-read": "wants to read a file"
        default: "wants to use \(tool)"
        }
    }
}
