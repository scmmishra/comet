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
            Image(decorative: "Antigravity")
                .resizable()
                .interpolation(.high)
                .frame(width: size, height: size)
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
