import CometKit
import SwiftUI

struct AgentGlyph: View {
    // Nil for an agent the phone has no mark for.
    let agent: AgentId?
    var size: CGFloat = 15

    var body: some View {
        (agent.map { Image(decorative: Self.asset($0)) } ?? Image(systemName: "sparkle"))
            .resizable()
            .interpolation(.high)
            .frame(width: size, height: size)
    }

    private static func asset(_ agent: AgentId) -> String {
        switch agent {
        case .claude: "Claude"
        case .codex: "Codex"
        case .antigravity: "Antigravity"
        }
    }
}

extension AgentId {
    // Its glyph's colour on a plain ground.
    var tint: Color { self == .claude ? CometTheme.claude : CometTheme.fg }
}

struct CometMarkView: View {
    var size: CGFloat = 28

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                .fill(LinearGradient(colors: [Color(hex: 0x1C1C1F), Color(hex: 0x050506)], startPoint: .top, endPoint: .bottom))
            Canvas { ctx, canvasSize in
                let scale = min(canvasSize.width, canvasSize.height) / 1024.0
                func circle(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat) -> Path {
                    Path(ellipseIn: CGRect(x: (cx - r) * scale, y: (cy - r) * scale, width: r * 2 * scale, height: r * 2 * scale))
                }
                let cream = Color(hex: 0xF5F5F2)
                for (cx1, cy1, r1, cx2, cy2, r2) in [
                    (512.0, 512.0, 270.0, 526.1, 497.9, 250.0),
                    (564.3, 459.7, 196.0, 575.6, 448.4, 180.0),
                    (611.0, 413.0, 130.0, 620.2, 403.8, 117.0),
                ] {
                    var ring = Path()
                    ring.addPath(circle(cx1, cy1, r1))
                    ring.addPath(circle(cx2, cy2, r2))
                    ctx.fill(ring, with: .color(cream), style: FillStyle(eoFill: true))
                }
                ctx.fill(circle(652, 372, 72), with: .color(cream))
            }
        }
        .frame(width: size, height: size)
    }
}
