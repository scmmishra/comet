import SwiftUI

extension View {
    // A page of Settings: grouped rows on the sheet's ground, under a title in the bar.
    func settingsPage(_ title: String) -> some View {
        listStyle(.insetGrouped)
            .listSectionSpacing(14)
            .scrollContentBackground(.hidden)
            .background(CometTheme.sheet)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
    }
}

// A row of Settings that opens a menu: its name, and the choice at the end. At the accessibility sizes the choice goes
// under the name, as in `IconRowLabel`.
struct SettingsMenuRow<Choices: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    let value: String
    @ViewBuilder let choices: Choices

    var body: some View {
        Menu {
            choices
        } label: {
            HStack(spacing: 6) {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 2) {
                        titleText
                        valueText
                    }
                    Spacer(minLength: 16)
                } else {
                    titleText.layoutPriority(1)
                    Spacer(minLength: 16)
                    valueText
                }
                Image(systemName: "chevron.up.chevron.down")
                    .cometFont(12, weight: .medium)
                    .foregroundStyle(CometTheme.fg3)
            }
            .contentShape(Rectangle())
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(title), \(value)")
        }
    }

    private var titleText: some View {
        Text(title)
            .cometFont(16)
            .foregroundStyle(CometTheme.fg)
    }

    private var valueText: some View {
        Text(value)
            .cometFont(16)
            .foregroundStyle(CometTheme.fg2)
            .lineLimit(1)
    }
}

// One choice of a settings menu, with a check while it is the one set.
struct SettingsChoice: View {
    let title: String
    var detail: String?
    let isOn: Bool
    let onPick: () -> Void

    var body: some View {
        Toggle(isOn: Binding(get: { isOn }, set: { _ in onPick() })) {
            Text(title)
            if let detail, !detail.isEmpty { Text(detail) }
        }
    }
}
