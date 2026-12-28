import CometKit
import SwiftUI

struct ThreadHeader: View {
    enum Leading {
        case back(() -> Void)
        // Unmarked while the sidebar covers the button, since the sidebar shows which thread wants the user.
        case sidebar(() -> Void, marked: Bool)
        // The sidebar shows beside the thread, so the header has nothing to lead with.
        case none
    }

    private static let button: CGFloat = 44
    private static let pillButton = CGSize(width: 42, height: 40)
    private static let pillPadding: CGFloat = 2
    private static let gap: CGFloat = 10
    private static let wideSides = pillButton.width * 2 + pillPadding * 2 + gap

    let title: String
    let subtitle: String
    let mark: ProjectMark?
    let running: Int
    let needYou: String?
    let attention: Attention?
    let canStop: Bool
    // Nil until the thread has a session to act on.
    let actions: ThreadActions?
    let leading: Leading
    // The wide layout's header has the Space button beside ⋯, lit while Space details show. Nil keeps the phone's.
    var spaceShown: Bool? = nil
    let onDetails: () -> Void
    let onAsk: (ThreadDialog) -> Void
    let onFork: () -> Void
    let onStop: () -> Void
    let onClear: () -> Void

    // No GlassEffectContainer: the ⋯ menu grows out of the header's glass, and inside a container the system menu
    // handed a tap on its top row to its own background, so the item did nothing.
    var body: some View {
        Group {
            if let spaceShown {
                wide(spaceShown: spaceShown)
            } else {
                phone
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 4)
        .padding(.bottom, 8)
        .overlay(alignment: .topLeading) {
            if let attention, marksLeading {
                AttentionDot(attention: attention)
                    .offset(x: 14 + Self.button - 13, y: 4 - 2)
                    .followsColumnEdge(.leading)
            }
        }
    }

    private var phone: some View {
        HStack(spacing: Self.gap) {
            leadingButton
            titleButton(fills: true)
            menu(width: Self.button, height: Self.button)
                .cometGlass(in: .circle, interactive: true)
            .accessibilityLabel("Thread Actions")
        }
    }

    private func wide(spaceShown: Bool) -> some View {
        CentredHeader(sides: Self.wideSides) {
            leadingButton
        } title: {
            titleButton(fills: false)
        } trailing: {
            HStack(spacing: 0) {
                Button(action: onDetails) {
                    Image(systemName: "sidebar.right")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(CometTheme.fg)
                        .frame(width: Self.pillButton.width, height: Self.pillButton.height)
                        .background(spaceShown ? CometTheme.fill2 : .clear, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityLabel("Space Details")
                .accessibilityAddTraits(spaceShown ? .isSelected : [])
                menu(width: Self.pillButton.width, height: Self.pillButton.height)
            }
            .padding(.horizontal, Self.pillPadding)
            .frame(height: Self.button)
            .cometGlass(in: .capsule, interactive: true)
        }
    }

    @ViewBuilder
    private var leadingButton: some View {
        switch leading {
        case .back(let action):
            GlassCircleButton(systemImage: "chevron.left", label: leadingLabel("Threads"), action: action)
        case .sidebar(let action, _):
            GlassCircleButton(systemImage: "sidebar.left", label: leadingLabel("Show Sidebar"), action: action)
        case .none:
            EmptyView()
        }
    }

    private func titleButton(fills: Bool) -> some View {
        Button(action: onDetails) {
            HeaderTitle(title: title, subtitle: subtitle, mark: mark, running: running, needYou: needYou, fills: fills)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .cometGlass(in: .capsule, interactive: true)
        .accessibilityHint("Shows the project's details")
    }

    private func menu(width: CGFloat, height: CGFloat) -> some View {
        ThreadActionsMenu(
            detailsTitle: spaceShown == nil ? "Project Details" : "Space Details", canStop: canStop, actions: actions, width: width, height: height,
            onDetails: onDetails, onAsk: onAsk, onFork: onFork, onStop: onStop, onClear: onClear
        )
        .equatable()
    }

    private var marksLeading: Bool {
        switch leading {
        case .back: true
        case .sidebar(_, let marked): marked
        case .none: false
        }
    }

    private func leadingLabel(_ name: String) -> String {
        switch attention {
        case .needsYou: "\(name), one needs you"
        case .unread: "\(name), one is unread"
        case nil: name
        }
    }
}

// The thread's ⋯ menu. A menu that SwiftUI updates while it is open rebuilds its rows, and a tap whose row goes away
// under the finger does nothing. The thread view redraws on many changes, such as a notice, so the menu redraws only
// when what it shows changes. The actions belong to the thread, so they stay the same while it shows.
private struct ThreadActionsMenu: View, Equatable {
    let detailsTitle: String
    let canStop: Bool
    let actions: ThreadActions?
    let width: CGFloat
    let height: CGFloat
    let onDetails: () -> Void
    let onAsk: (ThreadDialog) -> Void
    let onFork: () -> Void
    let onStop: () -> Void
    let onClear: () -> Void

    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.detailsTitle == b.detailsTitle && a.canStop == b.canStop && a.actions == b.actions && a.width == b.width && a.height == b.height
    }

    var body: some View {
        Menu {
            Button(detailsTitle, systemImage: "info.circle", action: onDetails)
            if let actions {
                Divider()
                if actions.rename {
                    Button("Rename", systemImage: "pencil") { onAsk(.rename) }
                }
                if actions.fork {
                    Button("Fork", systemImage: "arrow.triangle.branch", action: onFork)
                }
                Button("Copy Session ID", systemImage: "doc.on.doc") { UIPasteboard.general.string = actions.sessionId }
            }
            Divider()
            if canStop {
                Button("Stop Agent", systemImage: "stop.circle", role: .destructive, action: onStop)
            }
            Button("Clear Thread", systemImage: "eraser", role: .destructive, action: onClear)
            if let actions, actions.delete {
                Button("Delete", systemImage: "trash", role: .destructive) { onAsk(.delete(sessionId: actions.sessionId)) }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(CometTheme.fg)
                .frame(width: width, height: height)
                .contentShape(Capsule())
                .hoverEffect(.highlight)
        }
        .accessibilityLabel("Thread Actions")
    }
}
