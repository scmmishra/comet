import CometKit
import SwiftUI

struct PermissionCard: View {
    let agent: AgentId
    let kind: String
    let tool: String
    let detail: String
    let reason: String?
    let allowSession: Bool
    let onAnswer: (PermissionAnswer) -> Void

    var body: some View {
        DockCard(agent: agent, title: "\(agent.displayName) \(ask)") {
            Text(detail.isEmpty ? tool : detail)
                .font(.system(size: 13, design: .monospaced))
                .lineSpacing(4)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(6)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(CometTheme.code, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(CometTheme.separator, lineWidth: 0.5))
                .padding(.top, 12)
            if let reason, !reason.isEmpty {
                Text(reason)
                    .font(.system(size: 14))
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
            .padding(.top, 14)
            if allowSession {
                Button("Allow for This Session") { onAnswer(.allowSession) }
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(CometTheme.accent)
                    .buttonStyle(.plain)
                    .frame(maxWidth: .infinity)
                    .frame(height: 40)
                    .padding(.top, 6)
                    .padding(.bottom, -8)
            }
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
