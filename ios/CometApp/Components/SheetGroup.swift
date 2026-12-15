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
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(CometTheme.fg2)
                    .padding(.leading, 16)
            }
            VStack(spacing: 0) { content }
                .background(fill, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        }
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
