import CometKit
import SwiftUI

struct ThreadView: View {
    @Environment(\.colorScheme) private var scheme
    @Bindable var store: CometStore
    let tabId: String
    let onBack: () -> Void
    let onOpenCards: () -> Void

    @State private var draft = ""

    private var tab: TabInfo? {
        store.tabs.first { $0.id == tabId }
    }

    private var session: TabSessionState {
        store.session(for: tabId)
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            CometTheme.ground(scheme).ignoresSafeArea()

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        Color.clear.frame(height: 62)

                        if !session.hydrated && session.items.isEmpty {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Loading thread…")
                                    .font(.system(size: 14))
                                    .foregroundStyle(CometTheme.fg2(scheme))
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.top, 48)
                        } else if session.items.isEmpty {
                            emptyPromptState
                        } else {
                            ForEach(session.items) { item in
                                ThreadItemView(
                                    item: item,
                                    onAnswerPermission: { reqId, answer in
                                        store.answerPermission(tabId: tabId, requestId: reqId, answer: answer)
                                    },
                                    onAnswerQuestion: { reqId, answers in
                                        store.answerQuestion(tabId: tabId, requestId: reqId, answers: answers)
                                    }
                                )
                                .id(item.id)
                            }
                        }

                        if session.busy {
                            HStack(spacing: 10) {
                                MatrixLoaderView()
                                Text(session.stopping ? "Stopping…" : "Working…")
                                    .font(.system(size: 13))
                                    .foregroundStyle(CometTheme.fg2(scheme))
                            }
                            .id("working-tail")
                        }

                        Color.clear.frame(height: 92).id("bottom-anchor")
                    }
                    .padding(.horizontal, 18)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: session.items.count) { _, _ in
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
                .onAppear {
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }
            .overlay(alignment: .top) {
                floatingHeader
            }

            ComposerView(
                store: store,
                tabId: tabId,
                tab: tab,
                session: session,
                text: $draft
            )
        }
        .toolbar(.hidden, for: .navigationBar)
    }

    private var emptyPromptState: some View {
        VStack(spacing: 12) {
            if let tab {
                AgentGlyph(agent: tab.agent, size: 28)
                    .foregroundStyle(tab.agent == .claude ? CometTheme.claude : CometTheme.fg2(scheme))
                Text(tab.projectName)
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(CometTheme.fg(scheme))
                Text("Ask \(tab.agent.displayName) to read, edit, or run commands in \(tab.projectName).")
                    .font(.system(size: 14))
                    .foregroundStyle(CometTheme.fg2(scheme))
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 76)
        .padding(.horizontal, 24)
    }

    private var floatingHeader: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                Button(action: onBack) {
                    Image(systemName: "line.3.horizontal")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(CometTheme.fg(scheme))
                        .frame(width: 40, height: 40)
                        .overlay(alignment: .topTrailing) {
                            if store.hasOtherAttention(excluding: tabId) {
                                Circle()
                                    .fill(CometTheme.amber)
                                    .frame(width: 8, height: 8)
                                    .overlay(Circle().stroke(CometTheme.ground(scheme), lineWidth: 1.5))
                                    .offset(x: -2, y: 2)
                            }
                        }
                }
                .glassEffect(.regular.interactive(), in: .circle)

                Button(action: onOpenCards) {
                    VStack(spacing: 1) {
                        Text(tab?.title ?? "Thread")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(CometTheme.fg(scheme))
                            .lineLimit(1)
                        Text(subtitleText)
                            .font(.system(size: 11))
                            .foregroundStyle(CometTheme.fg2(scheme))
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 16)
                    .frame(maxWidth: 240)
                    .frame(height: 42)
                }
                .glassEffect(.regular.interactive(), in: .capsule)

                Menu {
                    if let tab {
                        Section("Agent") {
                            ForEach(AgentId.allCases) { agent in
                                Button {
                                    store.updateTabSettings(tabId: tabId, agent: agent)
                                } label: {
                                    Label(agent.displayName, systemImage: tab.agent == agent ? "checkmark" : "")
                                }
                            }
                        }
                        Section("Permission Mode") {
                            ForEach(PermissionMode.allCases) { mode in
                                Button {
                                    store.updateTabSettings(tabId: tabId, permissionMode: mode)
                                } label: {
                                    Label(mode.displayName, systemImage: tab.permissionMode == mode ? "checkmark" : "")
                                }
                            }
                        }
                    }
                    Divider()
                    if session.busy {
                        Button(role: .destructive) {
                            store.interrupt(tabId: tabId)
                        } label: {
                            Label("Stop Agent", systemImage: "stop.circle")
                        }
                    }
                    Button(role: .destructive) {
                        store.clearThread(tabId: tabId)
                    } label: {
                        Label("Clear Thread", systemImage: "trash")
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(CometTheme.fg(scheme))
                        .frame(width: 40, height: 40)
                }
                .glassEffect(.regular.interactive(), in: .circle)
            }
            .padding(.horizontal, 14)
            .padding(.top, 6)
            .padding(.bottom, 12)
        }
        .background(
            LinearGradient(
                colors: [CometTheme.ground(scheme).opacity(0.92), CometTheme.ground(scheme).opacity(0.55), CometTheme.ground(scheme).opacity(0)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .top)
        )
    }

    private var subtitleText: String {
        guard let tab else { return "" }
        if let branch = store.branchFor(tab: tab), !branch.isEmpty {
            return "\(tab.projectName) · \(branch)"
        }
        return tab.projectName
    }
}

struct MatrixLoaderView: View {
    @Environment(\.colorScheme) private var scheme
    @State private var tick = 0

    var body: some View {
        VStack(spacing: 2) {
            ForEach(0..<3, id: \.self) { r in
                HStack(spacing: 2) {
                    ForEach(0..<3, id: \.self) { c in
                        let active = ((r * 3 + c + tick) % 4) == 0
                        RoundedRectangle(cornerRadius: 0.5)
                            .fill(CometTheme.fg2(scheme))
                            .frame(width: 3, height: 3)
                            .opacity(active ? 0.95 : 0.25)
                    }
                }
            }
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(220))
                tick = (tick + 1) % 9
            }
        }
    }
}
