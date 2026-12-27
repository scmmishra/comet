import CometKit
import SwiftUI

struct AgentTile: View {
    let agent: AgentId?
    var badge: Attention?
    var size: CGFloat = 32
    var badgeRing: Color = CometTheme.card

    private static let codexFill = Color(hex: 0x0B0B0C)
    private static let antigravityFill = Color(light: 0xF4F4F6, dark: 0x25262B)
    private static let antigravityEdge = Color(light: (0x000000, 0.07), dark: (0xFFFFFF, 0.1))
    private static let claudeFill = LinearGradient(colors: [Color(hex: 0xE58E6E), Color(hex: 0xC65C3B)], startPoint: .top, endPoint: .bottom)

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.29, style: .continuous)
        ZStack {
            switch agent {
            case .claude:
                shape.fill(Self.claudeFill)
            case .codex:
                shape.fill(Self.codexFill).overlay(shape.strokeBorder(.white.opacity(0.22), lineWidth: 0.5))
            case .antigravity:
                shape.fill(Self.antigravityFill).overlay(shape.strokeBorder(Self.antigravityEdge, lineWidth: 0.5))
            case nil:
                shape.fill(CometTheme.fill2)
            }
            AgentGlyph(agent: agent, size: (size * 0.54).rounded())
                .foregroundStyle(agent == nil ? CometTheme.fg2 : .white)
        }
        .frame(width: size, height: size)
        .overlay(alignment: .topTrailing) {
            if let badge {
                Circle()
                    .fill(badge == .needsYou ? CometTheme.amber : CometTheme.accent)
                    .frame(width: 11, height: 11)
                    .padding(2)
                    .background(badgeRing, in: Circle())
                    .offset(x: 5, y: -5)
            }
        }
    }
}
