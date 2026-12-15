import CometKit
import SwiftUI

struct HomeBottomBar: View {
    @Binding var filter: TabFilterMode
    let onSettings: () -> Void
    let onSearch: () -> Void
    let onNewThread: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                GlassCircleButton(systemImage: "gearshape", label: "Settings", size: 50, iconSize: 20, action: onSettings)
                Spacer()
                HStack(spacing: 0) {
                    Button(action: onSearch) {
                        icon("magnifyingglass", tint: CometTheme.fg)
                    }
                    .buttonStyle(.plain)
                    .hoverEffect(.highlight)
                    .accessibilityLabel("Search")
                    Menu {
                        Picker("Filter", selection: $filter) {
                            ForEach(TabFilterMode.allCases, id: \.self) { mode in
                                Text(mode.label).tag(mode)
                            }
                        }
                    } label: {
                        icon("line.3.horizontal.decrease", tint: filter == .all ? CometTheme.fg : CometTheme.accent)
                    }
                    .accessibilityLabel("Filter")
                }
                .padding(.horizontal, 6)
                .frame(height: 50)
                .glassEffect(.regular.interactive(), in: .capsule)
                Button(action: onNewThread) {
                    Image(systemName: "plus")
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 50, height: 50)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .glassEffect(.regular.tint(CometTheme.accent).interactive(), in: .circle)
                .accessibilityLabel("New Thread")
            }
        }
    }

    private func icon(_ name: String, tint: Color) -> some View {
        Image(systemName: name)
            .font(.system(size: 19, weight: .medium))
            .foregroundStyle(tint)
            .frame(width: 46, height: 44)
            .contentShape(Rectangle())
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
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(CometTheme.fg2)
                    TextField(prompt, text: $query)
                        .font(.system(size: 16.5))
                        .foregroundStyle(CometTheme.fg)
                        .tint(CometTheme.accent)
                        .focused(focused)
                        .submitLabel(.search)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                }
                .padding(.horizontal, 14)
                .frame(height: 48)
                .glassEffect(.regular.interactive(), in: .capsule)
                if let onClose {
                    GlassCircleButton(systemImage: "xmark", label: "Close Search", size: 48, iconSize: 18, action: onClose)
                }
            }
        }
    }
}
