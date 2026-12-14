import SwiftUI

// The list a trigger opens above the composer. It grows with its rows, up to a cap, then scrolls. It floats over the
// thread, so its surface is a blur under a mostly solid fill: Liquid Glass alone let the thread's text read through.
struct PickerList<Content: View>: View {
    private static var maxHeight: CGFloat { 300 }
    private static var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 24, style: .continuous) }

    @ViewBuilder let content: Content
    @State private var height: CGFloat = 0

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                content
            }
            .padding(6)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(height, Self.maxHeight))
        .background {
            Self.shape.fill(.regularMaterial)
            Self.shape.fill(CometTheme.glass)
        }
        .clipShape(Self.shape)
        .overlay { Self.shape.strokeBorder(CometTheme.glassEdge, lineWidth: 0.5) }
        .shadow(color: .black.opacity(0.28), radius: 12, y: 8)
    }
}

struct PickerHeader: View {
    let title: String

    var body: some View {
        Text(title)
            .font(.system(size: 12.5, weight: .semibold))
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
    let action: (() -> Void)?

    var body: some View {
        if let action {
            Button(action: action) { row }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
        } else {
            row.accessibilityElement(children: .combine)
        }
    }

    private var row: some View {
        HStack(spacing: 10) {
            icon
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 15, weight: .semibold))
                    .tracking(-0.15)
                    .foregroundStyle(CometTheme.fg)
                if !detail.isEmpty {
                    Text(detail)
                        .font(.system(size: 12.5))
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
            .font(.system(size: 14))
            .foregroundStyle(CometTheme.fg2)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 10)
            .padding(.vertical, 14)
    }
}
