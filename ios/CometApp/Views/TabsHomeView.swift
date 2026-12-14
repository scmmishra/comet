import CometKit
import SwiftUI

struct TabsHomeView: View {
    @Environment(\.colorScheme) private var scheme
    @Bindable var store: CometStore
    @Binding var themeRaw: String
    let onOpenTab: (String) -> Void
    let onOpenSheet: (ActiveSheet) -> Void

    @State private var searchOpen = false
    @FocusState private var searchFocused: Bool

    var body: some View {
        ZStack(alignment: .bottom) {
            CometTheme.tabsGround(scheme).ignoresSafeArea()

            VStack(spacing: 0) {
                topBar

                List {
                    if hasConnectionBanner {
                        connectionBanner
                            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 12, trailing: 16))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }

                    if store.filterMode != .all {
                        filterStatusRow
                            .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 8, trailing: 22))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }

                    if case .unpaired = store.connectionState, store.tabs.isEmpty {
                        unpairedCard
                            .listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 16, trailing: 16))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else if store.groupedProjectPaths.isEmpty {
                        emptyTabsState
                            .listRowInsets(EdgeInsets(top: 40, leading: 16, bottom: 16, trailing: 16))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else {
                        ForEach(store.groupedProjectPaths, id: \.self) { project in
                            projectSection(project)
                                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 18, trailing: 16))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                        }
                    }

                    Color.clear
                        .frame(height: 92)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .refreshable {
                    store.reconnect()
                }
            }

            bottomDock
        }
        .toolbar(.hidden, for: .navigationBar)
    }

    // MARK: - Top Bar

    private var topBar: some View {
        HStack {
            Button {
                onOpenSheet(.connect)
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: "laptopcomputer")
                        .font(.system(size: 16, weight: .medium))
                    Text(macLabel)
                        .font(.system(size: 17, weight: .semibold))
                        .tracking(-0.3)
                    Circle()
                        .fill(statusDotColor)
                        .frame(width: 6.5, height: 6.5)
                }
                .foregroundStyle(CometTheme.fg(scheme))
            }
            .buttonStyle(.plain)

            Spacer()

            Button {
                onOpenSheet(.connect)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(CometTheme.fg(scheme))
                    .frame(width: 34, height: 34)
                    .background(CometTheme.fg(scheme).opacity(0.07), in: Circle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 18)
        .padding(.top, 10)
        .padding(.bottom, 12)
    }

    private var macLabel: String {
        if let mac = store.connectionState.pairedMac {
            return mac.hostname.isEmpty ? "Mac" : mac.hostname
        }
        return "Comet"
    }

    private var statusDotColor: Color {
        switch store.connectionState {
        case .connected: return CometTheme.green
        case .connecting, .pairingPending, .reconnecting: return CometTheme.amber
        case .revoked, .disconnected: return CometTheme.red
        case .unpaired: return CometTheme.fg3(scheme)
        }
    }

    // MARK: - Connection & Filter Banners

    private var hasConnectionBanner: Bool {
        switch store.connectionState {
        case .reconnecting, .disconnected, .revoked: return true
        default: return false
        }
    }

    @ViewBuilder
    private var connectionBanner: some View {
        switch store.connectionState {
        case .reconnecting(_, let reason), .disconnected(_, let reason):
            HStack(spacing: 10) {
                Text(reason)
                    .font(.system(size: 13))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .lineLimit(2)
                Spacer(minLength: 8)
                Button("Reconnect") {
                    store.reconnect()
                }
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(CometTheme.blue, in: Capsule())
                .buttonStyle(.plain)
            }
            .padding(13)
            .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))

        case .revoked(let reason):
            HStack(spacing: 10) {
                Text(reason)
                    .font(.system(size: 13))
                    .foregroundStyle(CometTheme.red)
                Spacer()
                Button("Pair") {
                    onOpenSheet(.connect)
                }
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(CometTheme.blue, in: Capsule())
                .buttonStyle(.plain)
            }
            .padding(13)
            .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))

        default:
            EmptyView()
        }
    }

    private var filterStatusRow: some View {
        HStack {
            Text("Filtered: \(store.filterMode.label)")
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(CometTheme.fg2(scheme))
            Spacer()
            Button("Clear") {
                store.filterMode = .all
            }
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(CometTheme.cometBlue)
            .buttonStyle(.plain)
        }
    }

    private var unpairedCard: some View {
        VStack(spacing: 16) {
            CometMarkView(size: 52)
            VStack(spacing: 6) {
                Text("Connect to your Mac")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(CometTheme.fg(scheme))
                Text("Enable Allow my other devices in Comet Settings on your Mac, then scan the QR code over Tailscale.")
                    .font(.system(size: 14))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .multilineTextAlignment(.center)
            }
            VStack(spacing: 10) {
                #if DEBUG || targetEnvironment(macCatalyst) || targetEnvironment(simulator)
                Button {
                    store.connectLocalCore()
                } label: {
                    Label("Connect to Local Mac Core", systemImage: "bolt.horizontal.circle")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(CometTheme.blue, in: Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    onOpenSheet(.connect)
                } label: {
                    Label("Pair via Tailscale QR", systemImage: "qrcode.viewfinder")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CometTheme.fg(scheme))
                        .frame(maxWidth: .infinity)
                        .frame(height: 42)
                        .background(CometTheme.raised(scheme), in: Capsule())
                }
                .buttonStyle(.plain)
                #else
                Button {
                    onOpenSheet(.connect)
                } label: {
                    Label("Pair with Mac", systemImage: "qrcode.viewfinder")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(CometTheme.blue, in: Capsule())
                }
                .buttonStyle(.plain)
                #endif

                Button {
                    store.enableDemoMode()
                } label: {
                    Text("Preview UI with Demo Data")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CometTheme.fg2(scheme))
                        .frame(maxWidth: .infinity)
                        .frame(height: 40)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(22)
        .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    private var emptyTabsState: some View {
        VStack(spacing: 10) {
            Text(store.searchQuery.isEmpty ? "No open tabs on this Mac" : "No matching tabs")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(CometTheme.fg2(scheme))
            if store.connectionState.isConnected {
                Button("Start a session") {
                    onOpenSheet(.newTab)
                }
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(CometTheme.cometBlue)
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity)
    }

    // MARK: - Inset Grouped Project Sections

    private func projectSection(_ project: String) -> some View {
        let projectTabs = store.tabs(inProject: project)
        let folderName = URL(fileURLWithPath: project).lastPathComponent

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(folderName)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(CometTheme.fg2(scheme))
                Spacer()
                Button {
                    let defaultAgent = store.settings?.threads.agent ?? .claude
                    let id = store.createTab(project: project, agent: defaultAgent)
                    onOpenTab(id)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(CometTheme.fg3(scheme))
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 8)

            VStack(spacing: 0) {
                ForEach(Array(projectTabs.enumerated()), id: \.element.id) { index, tab in
                    tabRow(tab)
                        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                            Button(role: .destructive) {
                                store.closeTab(tab.id)
                            } label: {
                                Label("Close", systemImage: "xmark")
                            }
                        }

                    if let pending = store.session(for: tab.id).pendingPermission {
                        rowDivider
                        approvalSubRow(tab: tab, tool: pending.tool, detail: pending.detail)
                    }

                    if index < projectTabs.count - 1 {
                        rowDivider
                    }
                }
            }
            .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        }
    }

    private func tabRow(_ tab: TabInfo) -> some View {
        let sess = store.session(for: tab.id)
        let badge: TileBadgeKind = sess.needsAttention ? .amber : (sess.busy || sess.unread ? .blue : .none)
        let branch = store.branchFor(tab: tab)
        let space = store.spaces[tab.project]

        return Button {
            onOpenTab(tab.id)
        } label: {
            HStack(spacing: 12) {
                AgentTile(agent: tab.agent, badge: badge)

                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(tab.title)
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(CometTheme.fg(scheme))
                        .lineLimit(1)

                    if let branch, !branch.isEmpty {
                        Text(branch)
                            .font(.system(size: 13))
                            .foregroundStyle(CometTheme.fg3(scheme))
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 7) {
                    if sess.busy {
                        WorkingDotsView()
                    } else if let changes = space?.changes, changes.additions + changes.deletions > 0 {
                        HStack(spacing: 4) {
                            Text("+\(changes.additions)")
                                .foregroundStyle(CometTheme.green)
                            Text("-\(changes.deletions)")
                                .foregroundStyle(CometTheme.red)
                        }
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(CometTheme.fg3(scheme))
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func approvalSubRow(tab: TabInfo, tool: String, detail: String) -> some View {
        Button {
            onOpenTab(tab.id)
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(LinearGradient(colors: [Color(hex: 0xF5B942), Color(hex: 0xD48912)], startPoint: .topLeading, endPoint: .bottomTrailing))
                    Image(systemName: "lock.fill")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(.white)
                }
                .frame(width: 30, height: 30)
                .overlay(alignment: .topTrailing) {
                    Circle()
                        .fill(CometTheme.blue)
                        .frame(width: 8.5, height: 8.5)
                        .overlay(Circle().stroke(CometTheme.card(scheme), lineWidth: 1.5))
                        .offset(x: 2.5, y: -2.5)
                }

                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("Allow \(detail.isEmpty ? tool : detail)?")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(CometTheme.fg(scheme))
                        .lineLimit(1)
                    Text("needs approval")
                        .font(.system(size: 13))
                        .foregroundStyle(CometTheme.fg3(scheme))
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Image(systemName: "chevron.right")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(CometTheme.fg3(scheme))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var rowDivider: some View {
        Rectangle()
            .fill(CometTheme.hairline(scheme))
            .frame(height: 0.5)
            .padding(.leading, 56)
            .padding(.trailing, 16)
    }

    // MARK: - Bottom Liquid Glass Dock

    private var bottomDock: some View {
        VStack(spacing: 10) {
            if searchOpen {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 14))
                        .foregroundStyle(CometTheme.fg3(scheme))
                    TextField("Search tabs or projects", text: $store.searchQuery)
                        .font(.system(size: 15))
                        .focused($searchFocused)
                        .submitLabel(.search)
                    if !store.searchQuery.isEmpty {
                        Button {
                            store.searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 14))
                                .foregroundStyle(CometTheme.fg3(scheme))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 15)
                .frame(height: 44)
                .glassEffect(.regular.interactive(), in: .capsule)
                .padding(.horizontal, 18)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            GlassEffectContainer(spacing: 12) {
                HStack {
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            themeRaw = themeRaw == "dark" ? "light" : "dark"
                        }
                    } label: {
                        Image(systemName: scheme == .dark ? "sun.max" : "moon")
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(CometTheme.fg(scheme))
                            .frame(width: 48, height: 48)
                    }
                    .glassEffect(.regular.interactive(), in: .circle)

                    Spacer()

                    HStack(spacing: 10) {
                        HStack(spacing: 2) {
                            Button {
                                withAnimation(.spring(duration: 0.28)) {
                                    searchOpen.toggle()
                                    if !searchOpen {
                                        store.searchQuery = ""
                                    } else {
                                        searchFocused = true
                                    }
                                }
                            } label: {
                                Image(systemName: "magnifyingglass")
                                    .font(.system(size: 16.5, weight: .medium))
                                    .foregroundStyle(searchOpen ? CometTheme.cometBlue : CometTheme.fg(scheme))
                                    .frame(width: 42, height: 42)
                            }

                            Button {
                                withAnimation(.easeInOut(duration: 0.18)) {
                                    store.filterMode = store.filterMode.next
                                }
                            } label: {
                                Image(systemName: "line.3.horizontal.decrease")
                                    .font(.system(size: 16.5, weight: .medium))
                                    .foregroundStyle(store.filterMode == .all ? CometTheme.fg(scheme) : CometTheme.cometBlue)
                                    .frame(width: 42, height: 42)
                                    .overlay(alignment: .topTrailing) {
                                        if store.filterMode != .all {
                                            Circle()
                                                .fill(CometTheme.cometBlue)
                                                .frame(width: 6, height: 6)
                                                .offset(x: -7, y: 9)
                                        }
                                    }
                            }
                        }
                        .padding(.horizontal, 6)
                        .frame(height: 48)
                        .glassEffect(.regular.interactive(), in: .capsule)

                        Button {
                            onOpenSheet(.newTab)
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 19, weight: .semibold))
                                .foregroundStyle(CometTheme.fabFg(scheme))
                                .frame(width: 48, height: 48)
                                .background(CometTheme.fabBg(scheme), in: Circle())
                        }
                        .glassEffect(.regular.interactive(), in: .circle)
                        .shadow(color: CometTheme.cometBlue.opacity(scheme == .dark ? 0.28 : 0.22), radius: 14, y: 4)
                    }
                }
                .padding(.horizontal, 18)
            }
        }
        .padding(.top, 16)
        .padding(.bottom, 10)
        .background(
            LinearGradient(
                colors: [CometTheme.tabsGround(scheme).opacity(0), CometTheme.tabsGround(scheme).opacity(0.94), CometTheme.tabsGround(scheme)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .bottom)
        )
    }
}

struct WorkingDotsView: View {
    @Environment(\.colorScheme) private var scheme
    @State private var phase = 0

    var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<3, id: \.self) { i in
                Circle()
                    .fill(CometTheme.fg2(scheme))
                    .frame(width: 3.5, height: 3.5)
                    .opacity(phase == i ? 1.0 : 0.3)
            }
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(320))
                phase = (phase + 1) % 3
            }
        }
    }
}
