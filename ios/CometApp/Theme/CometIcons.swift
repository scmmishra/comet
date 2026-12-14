import CometKit
import SwiftUI

struct ClaudeStarburstShape: Shape {
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height) / 16.0
        let ox = (rect.width - 16.0 * s) / 2.0
        let oy = (rect.height - 16.0 * s) / 2.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: ox + x * s, y: oy + y * s)
        }
        var p = Path()
        let lines: [(CGFloat, CGFloat, CGFloat, CGFloat)] = [
            (8, 1.5, 8, 14.5),
            (1.5, 8, 14.5, 8),
            (3.4, 3.4, 12.6, 12.6),
            (12.6, 3.4, 3.4, 12.6),
            (5.3, 1.9, 10.7, 14.1),
            (10.7, 1.9, 5.3, 14.1),
            (1.9, 5.3, 14.1, 10.7),
            (14.1, 5.3, 1.9, 10.7),
        ]
        for (x1, y1, x2, y2) in lines {
            p.move(to: pt(x1, y1))
            p.addLine(to: pt(x2, y2))
        }
        return p
    }
}

struct AntigravityArchShape: Shape {
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height) / 180.0
        let ox = (rect.width - 180.0 * s) / 2.0
        let oy = (rect.height - 180.0 * s) / 2.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: ox + x * s, y: oy + y * s)
        }
        var p = Path()
        p.move(to: pt(144.2, 149.1))
        p.addCurve(to: pt(152.7, 140.6), control1: pt(151.7, 154.7), control2: pt(163.0, 150.9))
        p.addCurve(to: pt(89.9, 28.1), control1: pt(121.7, 110.6), control2: pt(128.3, 28.1))
        p.addCurve(to: pt(27.1, 140.6), control1: pt(51.4, 28.1), control2: pt(58.0, 110.6))
        p.addCurve(to: pt(35.5, 149.1), control1: pt(15.8, 151.9), control2: pt(28.0, 154.7))
        p.addCurve(to: pt(89.9, 94.7), control1: pt(64.6, 129.4), control2: pt(62.7, 94.7))
        p.addCurve(to: pt(144.2, 149.1), control1: pt(117.1, 94.7), control2: pt(115.2, 129.4))
        p.closeSubpath()
        return p
    }
}

struct AgentGlyph: View {
    let agent: AgentId
    var size: CGFloat = 15

    var body: some View {
        switch agent {
        case .claude:
            ClaudeStarburstShape()
                .stroke(style: StrokeStyle(lineWidth: max(1.2, size * 0.09), lineCap: .round))
                .frame(width: size, height: size)
        case .codex:
            ZStack {
                Circle().stroke(lineWidth: max(1.2, size * 0.09))
                Circle().stroke(lineWidth: max(1.2, size * 0.09)).padding(size * 0.28)
            }
            .frame(width: size, height: size)
        case .antigravity:
            AntigravityArchShape()
                .fill(
                    LinearGradient(
                        colors: [Color(hex: 0xF6892C), Color(hex: 0xEE5A52), Color(hex: 0x3B8BFF)],
                        startPoint: .top,
                        endPoint: .bottomTrailing
                    )
                )
                .frame(width: size, height: size)
        }
    }
}

enum TileBadgeKind {
    case none
    case blue
    case amber
}

struct AgentTile: View {
    @Environment(\.colorScheme) private var scheme
    let agent: AgentId
    var badge: TileBadgeKind = .none

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(tileGradient)
                .overlay {
                    if agent != .claude {
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(.white.opacity(0.14), lineWidth: 0.5)
                    }
                }
            AgentGlyph(agent: agent, size: 15)
                .foregroundStyle(.white)
        }
        .frame(width: 30, height: 30)
        .overlay(alignment: .topTrailing) {
            if badge != .none {
                Circle()
                    .fill(badge == .amber ? CometTheme.amber : CometTheme.blue)
                    .frame(width: 8.5, height: 8.5)
                    .overlay(Circle().stroke(CometTheme.card(scheme), lineWidth: 1.5))
                    .offset(x: 2.5, y: -2.5)
            }
        }
    }

    private var tileGradient: LinearGradient {
        switch agent {
        case .claude:
            return LinearGradient(colors: [Color(hex: 0xE28362), Color(hex: 0xBF583A)], startPoint: .topLeading, endPoint: .bottomTrailing)
        case .codex:
            return LinearGradient(colors: [Color(hex: 0x2B2D35), Color(hex: 0x14151A)], startPoint: .topLeading, endPoint: .bottomTrailing)
        case .antigravity:
            return LinearGradient(colors: [Color(hex: 0x1B1D24), Color(hex: 0x0D0E12)], startPoint: .topLeading, endPoint: .bottomTrailing)
        }
    }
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
