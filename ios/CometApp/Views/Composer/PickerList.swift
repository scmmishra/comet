import SwiftUI

// The list a trigger opens above the composer. It grows with its rows, up to a cap, then scrolls. It floats over the
// thread, so its surface is a blur under a mostly solid fill: Liquid Glass alone let the thread's text read through.
struct PickerList<Content: View>: View {
    private static var maxHeight: CGFloat { 300 }
    private static var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 24, style: .continuous) }

    let selected: Int
    @ViewBuilder let content: Content
    @State private var height: CGFloat = 0
    @Environment(\.hardwareKeyboard) private var keyboard

    var body: some View {
        VStack(spacing: 0) {
            PickerScroll(selected: selected, onHeight: { height = $0 }) { content }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(height, Self.maxHeight))
            if keyboard { PickerKeys() }
        }
        .background {
            Self.shape.fill(.regularMaterial)
            Self.shape.fill(CometTheme.glass)
        }
        .clipShape(Self.shape)
        .overlay { Self.shape.strokeBorder(CometTheme.glassEdge, lineWidth: 0.5) }
        .shadow(color: .black.opacity(0.28), radius: 12, y: 8)
    }
}

struct PickerScroll<Content: View>: View {
    // The row the arrow keys moved to, which the list scrolls into view.
    let selected: Int
    var onHeight: (CGFloat) -> Void = { _ in }
    @ViewBuilder let content: Content

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    content
                }
                .padding(6)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { onHeight($0) }
                .id(PickerPlace.top)
            }
            .onChange(of: selected) { _, row in
                // The first row has a header above it, so the list goes all the way up.
                if row == 0 { proxy.scrollTo(PickerPlace.top, anchor: .top) } else { proxy.scrollTo(PickerPlace.row(row)) }
            }
        }
    }
}

enum PickerPlace: Hashable {
    case top
    case row(Int)
}

// The keys that work in the list, shown only with a hardware keyboard.
private struct PickerKeys: View {
    var body: some View {
        HStack(spacing: 14) {
            key(["↑", "↓"], "Move")
            key(["⏎"], "Pick")
            key(["esc"], "Close")
        }
        .cometFont(12)
        .foregroundStyle(CometTheme.fg3)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .overlay(alignment: .top) { Hairline().padding(.horizontal, 6) }
        .accessibilityHidden(true)
    }

    private func key(_ caps: [String], _ action: String) -> some View {
        HStack(spacing: 5) {
            ForEach(caps, id: \.self) { KeyCap(text: $0, size: .small) }
            Text(action)
        }
    }
}

struct PickerHeader: View {
    let title: String

    var body: some View {
        Text(title)
            .cometFont(12.5, weight: .semibold)
            .foregroundStyle(CometTheme.fg2)
            .lineLimit(1)
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .padding(.bottom, 4)
    }
}

struct PickerRow<Icon: View>: View {
    let title: AttributedString
    let detail: String
    var detailFromEnd = false
    let selected: Bool
    @ViewBuilder let icon: Icon
    let action: () -> Void

    var body: some View {
        Button(action: action) { row }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var row: some View {
        HStack(spacing: 10) {
            icon
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .cometFont(15, weight: .semibold)
                    .tracking(-0.15)
                    .foregroundStyle(CometTheme.fg)
                if !detail.isEmpty {
                    Text(detail)
                        .cometFont(12.5)
                        .foregroundStyle(CometTheme.fg2)
                        .truncationMode(detailFromEnd ? .head : .tail)
                }
            }
            .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .frame(minHeight: 46)
        .background(selected ? CometTheme.fill : .clear, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .contentShape(Rectangle())
    }
}

struct PickerMessage: View {
    let text: String

    var body: some View {
        Text(text)
            .cometFont(14)
            .foregroundStyle(CometTheme.fg2)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 10)
            .padding(.vertical, 14)
    }
}
