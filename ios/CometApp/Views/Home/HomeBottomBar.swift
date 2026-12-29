import CometKit
import SwiftUI

enum HomeBarMetrics {
    static let height: CGFloat = 50
    static let icon: CGFloat = 19
    static let cell = CGSize(width: 46, height: 44)
    static let inset: CGFloat = 6
}

struct HomeBarIcon: View {
    let systemImage: String
    var tint = CometTheme.fg

    var body: some View {
        Image(systemName: systemImage)
            .font(.system(size: HomeBarMetrics.icon, weight: .medium))
            .foregroundStyle(tint)
            .frame(width: HomeBarMetrics.cell.width, height: HomeBarMetrics.cell.height)
            .contentShape(Rectangle())
    }
}

struct ThreadFilterMenu: View {
    @Binding var filter: TabFilterMode

    var body: some View {
        Menu {
            Picker("Filter", selection: $filter) {
                ForEach(TabFilterMode.allCases, id: \.self) { mode in
                    Text(mode.label).tag(mode)
                }
            }
        } label: {
            HomeBarIcon(systemImage: "line.3.horizontal.decrease", tint: filter == .all ? CometTheme.fg : CometTheme.accent)
        }
        .accessibilityLabel("Filter")
    }
}

// Settings and Search keep their places on every page. The menu beside Search and the buttons after it belong to the page.
// No bar here uses GlassEffectContainer: on iOS 26 a Menu inside one ignores taps on its top row.
struct HomeBottomBar<PageMenu: View, Trailing: View>: View {
    let onSettings: () -> Void
    let onSearch: () -> Void
    @ViewBuilder let pageMenu: PageMenu
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack(spacing: 10) {
            GlassCircleButton(systemImage: "gearshape", label: "Settings", size: HomeBarMetrics.height, iconSize: 20, action: onSettings)
            Spacer()
            HStack(spacing: 0) {
                Button(action: onSearch) { HomeBarIcon(systemImage: "magnifyingglass") }
                    .buttonStyle(.plain)
                    .hoverEffect(.highlight)
                    .accessibilityLabel("Search")
                pageMenu
            }
            .padding(.horizontal, HomeBarMetrics.inset)
            .frame(height: HomeBarMetrics.height)
            .cometGlass(in: .capsule, interactive: true)
            trailing
        }
    }
}

struct NewThreadButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "plus")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: HomeBarMetrics.height, height: HomeBarMetrics.height)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .glassEffect(.regular.tint(CometTheme.accentFill).interactive(), in: .circle)
        .accessibilityLabel("New Thread")
    }
}

struct HomeSearchField: View {
    @Binding var query: String
    var focused: FocusState<Bool>.Binding
    var prompt = "Search"
    // With none, the field shows no ✕.
    let onClose: (() -> Void)?

    var body: some View {
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .cometFont(17, weight: .medium)
                        .foregroundStyle(CometTheme.fg2)
                    TextField(prompt, text: $query)
                        .cometFont(16.5)
                        .foregroundStyle(CometTheme.fg)
                        .tint(CometTheme.accent)
                        .focused(focused)
                        .submitLabel(.search)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .cometGlass(in: .capsule, interactive: true)
                if let onClose {
                    GlassCircleButton(systemImage: "xmark", label: "Close Search", size: 48, iconSize: 18, action: onClose)
                }
            }
        }
    }
}
