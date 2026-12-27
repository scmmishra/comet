import CometKit
import SwiftUI

// What a terminal on the Mac shows, over its thread. The phone reads it without opening it, so its size on the Mac stays.
struct TerminalScreenView: View {
    let store: CometStore
    let terminal: TerminalReference
    let onBack: () -> Void

    @Environment(\.scenePhase) private var scenePhase

    private var screen: TerminalScreen? { store.terminal(terminal.id) }
    private var live: Bool { store.canSend && scenePhase == .active }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(CometTheme.ground.ignoresSafeArea())
            .safeAreaBar(edge: .top, spacing: 0) {
                PushedHeader(backLabel: "Back", onBack: onBack) { fills in
                    HeaderTitle(title: terminal.title, subtitle: state, fills: fills)
                        .cometGlass(in: .capsule)
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(.isHeader)
                } trailing: {}
                    .background { GroundFade(edge: .top) }
            }
            .safeAreaBar(edge: .bottom, spacing: 0) {
                VStack(spacing: 8) {
                    if let notice = store.notice { NoticeToast(notice: notice, onDismiss: store.dismissNotice) }
                    if screen?.running == true, store.canSend { TerminalField(store: store, terminalId: terminal.id) }
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .background { EdgeSwipeBack().frame(width: 0, height: 0) }
            .task(id: live) { if live { await store.watchTerminal(terminal.id) } }
    }

    private var state: String {
        guard store.canSend else { return "Not connected" }
        guard let screen, screen.isRead else { return "Reading…" }
        return screen.running ? "Running" : "Not running"
    }

    @ViewBuilder
    private var content: some View {
        if let screen, !screen.text.isEmpty {
            TerminalLines(text: screen.text, cols: screen.cols)
        } else if let problem = screen?.problem {
            CenteredMessage(title: "Could not read the terminal", message: problem)
        } else if screen?.isRead == true {
            if screen?.running == true {
                CenteredMessage(title: "No output yet", message: "What it prints shows here.")
            } else if terminal.isCommand {
                CenteredMessage(title: "No output", message: "Run the command to see what it prints.")
            } else {
                CenteredMessage(title: "Not running", message: "Open this terminal on your Mac to start its shell.")
            }
        } else if !store.canSend {
            CenteredMessage(title: "Not connected", message: CometStore.unreachable)
        } else {
            Spinner()
        }
    }
}

// The rows of a terminal at its own width, which scroll both ways. It stays at the end as more comes, unless the user
// scrolled up.
private struct TerminalLines: View {
    private static let size: CGFloat = 12

    let text: String
    let cols: Int

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var lines: [AttributedString]?

    var body: some View {
        GeometryReader { proxy in
            ScrollView([.horizontal, .vertical]) {
                if let lines {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(lines.indices, id: \.self) { index in
                            Text(lines[index])
                                .textSelection(.enabled)
                                .fixedSize()
                        }
                    }
                    .cometFont(Self.size, design: .monospaced)
                    .foregroundStyle(CometTheme.fg)
                    .frame(width: max(proxy.size.width - ThreadMetrics.inset * 2, CGFloat(cols) * cell), alignment: .leading)
                    .padding(.horizontal, ThreadMetrics.inset)
                    .padding(.vertical, 8)
                }
            }
            .defaultScrollAnchor(.bottomLeading)
            .defaultScrollAnchor(.topLeading, for: .alignment)
            .scrollEdgeEffectStyle(.soft, for: .top)
            .scrollDismissesKeyboard(.interactively)
        }
        .task(id: text) {
            let text = text
            let drawn = await Task.detached { TerminalText(text).lines.map(Self.line) }.value
            if !Task.isCancelled { lines = drawn }
        }
    }

    private var cell: CGFloat {
        let font = UIFont.monospacedSystemFont(ofSize: CometType.scaled(Self.size, at: dynamicTypeSize), weight: .regular)
        return ("0" as NSString).size(withAttributes: [.font: font]).width
    }

    private nonisolated static func line(_ runs: [TerminalRun]) -> AttributedString {
        // A text view with no characters has no height.
        runs.isEmpty ? AttributedString(" ") : runs.reduce(into: AttributedString()) { $0 += drawn($1) }
    }

    private nonisolated static func drawn(_ run: TerminalRun) -> AttributedString {
        let style = run.style
        // Hidden text keeps its place, and the phone never shows or copies it.
        var text = AttributedString(style.hidden ? String(repeating: " ", count: run.text.count) : run.text)
        var (front, back) = (style.foreground?.color, style.background?.color)
        if style.inverse { (front, back) = (back ?? CometTheme.ground, front ?? CometTheme.fg) }
        if style.faint { front = (front ?? CometTheme.fg).opacity(0.6) }
        if let on = back { front = (front ?? CometTheme.fg).readable(on: on) }
        text.foregroundColor = front
        text.backgroundColor = back
        if style.bold || style.italic {
            text.inlinePresentationIntent = style.bold && style.italic ? [.stronglyEmphasized, .emphasized] : style.bold ? .stronglyEmphasized : .emphasized
        }
        if style.underline { text.underlineStyle = .single }
        if style.strikethrough { text.strikethroughStyle = .single }
        return text
    }
}

private extension Color {
    // A program picks its colours for a dark screen. On a background it can make text nobody can read, which then takes
    // the terminal's own text or ground, as on the Mac.
    nonisolated func readable(on background: Color) -> Color {
        let (text, back, fg, ground) = (UIColor(self), UIColor(background), UIColor(CometTheme.fg), UIColor(CometTheme.ground))
        return Color(uiColor: UIColor { traits in
            func contrast(_ color: UIColor) -> CGFloat {
                let (a, b) = (color.luminance(in: traits) + 0.05, back.luminance(in: traits) + 0.05)
                return max(a, b) / min(a, b)
            }
            if contrast(text) >= 3 { return text.resolvedColor(with: traits) }
            return (contrast(fg) >= contrast(ground) ? fg : ground).resolvedColor(with: traits)
        })
    }
}

private extension UIColor {
    func luminance(in traits: UITraitCollection) -> CGFloat {
        var (red, green, blue): (CGFloat, CGFloat, CGFloat) = (0, 0, 0)
        resolvedColor(with: traits).getRed(&red, green: &green, blue: &blue, alpha: nil)
        func linear(_ part: CGFloat) -> CGFloat { part <= 0.04045 ? part / 12.92 : pow((part + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
    }
}

private extension TerminalColor {
    var color: Color {
        switch self {
        case .named(let index): CometTheme.terminal[index]
        case .rgb(let hex): Color(hex: hex)
        }
    }
}
