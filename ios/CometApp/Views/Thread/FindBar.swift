import CometKit
import SwiftUI

// Find in Thread. It floats over the thread's top, which gives it room to scroll a match out from under it. Its surface
// is the picker list's, since Liquid Glass alone let the thread's text read through.
struct FindBar: View {
    private static let width: CGFloat = 340
    static let height: CGFloat = 48

    @Bindable var finder: ThreadFinder
    // Older items are still coming from the Mac.
    let partial: Bool
    let onClose: () -> Void

    @Environment(\.wideLayout) private var wide

    var body: some View {
        HStack(spacing: 8) {
            KeyField(text: $finder.query, placeholder: "Find in Thread", asks: finder.asks, onKey: key)
                .fixedSize(horizontal: false, vertical: true)
            if !finder.query.isEmpty {
                Text(count)
                    .cometFont(13)
                    .monospacedDigit()
                    .foregroundStyle(CometTheme.fg2)
                    .fixedSize()
            }
            HStack(spacing: 0) {
                button("chevron.up", "Previous Match") { finder.step(forward: false) }
                    .disabled(finder.matches.isEmpty)
                button("chevron.down", "Next Match") { finder.step(forward: true) }
                    .disabled(finder.matches.isEmpty)
                button("xmark", "Close Find", action: onClose)
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(maxWidth: wide ? Self.width : .infinity, minHeight: Self.height)
        .background {
            Capsule().fill(.regularMaterial)
            Capsule().fill(CometTheme.glass)
        }
        .overlay { Capsule().strokeBorder(CometTheme.glassEdge, lineWidth: 0.5) }
        .shadow(color: .black.opacity(0.28), radius: 12, y: 8)
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var count: String {
        if finder.searching { return "Searching…" }
        let total = finder.matches.count
        if let at = finder.at { return "\(at + 1) of \(total)" }
        if total > 0 { return total == 1 ? "1 match" : "\(total) matches" }
        return partial ? "No results yet" : "No results"
    }

    private func key(_ key: ComposerKey, shift: Bool) -> Bool {
        switch key {
        case .enter: finder.step(forward: !shift)
        case .escape: onClose()
        case .up, .down: return false
        }
        return true
    }

    private func button(_ systemImage: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(CometTheme.fg2)
                .frame(width: 38, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel(label)
    }
}
