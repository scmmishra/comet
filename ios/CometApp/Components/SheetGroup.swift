import SwiftUI

// An inset group of rows in a sheet, with an optional label above it. Each row after the first draws its divider.
struct SheetGroup<Content: View>: View {
    @Environment(\.sheetGroupFill) private var fill
    var label: String?
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let label {
                Text(label)
                    .cometFont(13.5, weight: .medium)
                    .foregroundStyle(CometTheme.fg2)
                    .padding(.leading, 16)
            }
            VStack(spacing: 0) { content }
                .background(fill, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        }
    }
}

// One fact of a group: its name, and its value at the end.
struct SheetRow<Value: View>: View {
    let title: String
    @ViewBuilder let value: Value

    init(_ title: String, @ViewBuilder value: () -> Value) {
        self.title = title
        self.value = value()
    }

    var body: some View {
        HStack(spacing: 12) {
            Text(title)
                .foregroundStyle(CometTheme.fg)
                .fixedSize()
            Spacer(minLength: 12)
            value
                .foregroundStyle(CometTheme.fg2)
                .monospacedDigit()
                .lineLimit(1)
        }
        .cometFont(16)
        .padding(.horizontal, 16)
        .frame(minHeight: 50)
        .accessibilityElement(children: .combine)
    }
}

struct SheetDivider: View {
    var body: some View {
        Hairline().padding(.leading, 16)
    }
}

extension EnvironmentValues {
    // A group on the sidebar's ground, such as Space details in the wide layout, takes the card colour instead.
    @Entry var sheetGroupFill = CometTheme.card2
}
