import CometKit
import SwiftUI

// The sizes of a glass pill of buttons: the phone's beside the title, and the sidebar's at its foot.
struct HomeBarMetrics {
    let height: CGFloat
    let icon: CGFloat
    let cell: CGSize
    let inset: CGFloat

    static let top = HomeBarMetrics(height: 38, icon: 16, cell: CGSize(width: 36, height: 34), inset: 4)
    static let bottom = HomeBarMetrics(height: 50, icon: 19, cell: CGSize(width: 46, height: 44), inset: 6)
}

struct HomeBarIcon: View {
    let systemImage: String
    let metrics: HomeBarMetrics
    var tint = CometTheme.fg

    var body: some View {
        Image(systemName: systemImage)
            .font(.system(size: metrics.icon, weight: .medium))
            .foregroundStyle(tint)
            .frame(width: metrics.cell.width, height: metrics.cell.height)
            .contentShape(Rectangle())
    }
}

struct HomeBarButton: View {
    let systemImage: String
    let label: String
    let metrics: HomeBarMetrics
    let action: () -> Void

    var body: some View {
        Button(action: action) { HomeBarIcon(systemImage: systemImage, metrics: metrics) }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel(label)
    }
}

struct ThreadFilterMenu: View {
    @Binding var filter: TabFilterMode
    let metrics: HomeBarMetrics

    var body: some View {
        Menu {
            Picker("Filter", selection: $filter) {
                ForEach(TabFilterMode.allCases, id: \.self) { mode in
                    Text(mode.label).tag(mode)
                }
            }
        } label: {
            HomeBarIcon(
                systemImage: "line.3.horizontal.decrease", metrics: metrics, tint: filter == .all ? CometTheme.fg : CometTheme.accent
            )
        }
        .accessibilityLabel("Filter")
    }
}

// No bar here uses GlassEffectContainer: on iOS 26 a Menu inside one ignores taps on its top row.
struct HomeBottomBar: View {
    @Binding var filter: TabFilterMode
    let onSettings: () -> Void
    let onSearch: () -> Void
    let onNewThread: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            GlassCircleButton(systemImage: "gearshape", label: "Settings", size: HomeBarMetrics.bottom.height, iconSize: 20, action: onSettings)
            Spacer()
            HStack(spacing: 0) {
                HomeBarButton(systemImage: "magnifyingglass", label: "Search", metrics: .bottom, action: onSearch)
                ThreadFilterMenu(filter: $filter, metrics: .bottom)
            }
            .padding(.horizontal, HomeBarMetrics.bottom.inset)
            .frame(height: HomeBarMetrics.bottom.height)
            .cometGlass(in: .capsule, interactive: true)
            Button(action: onNewThread) {
                Image(systemName: "plus")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: HomeBarMetrics.bottom.height, height: HomeBarMetrics.bottom.height)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .glassEffect(.regular.tint(CometTheme.accentFill).interactive(), in: .circle)
            .accessibilityLabel("New Thread")
        }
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
