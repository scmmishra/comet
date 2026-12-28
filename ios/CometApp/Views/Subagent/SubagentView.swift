import CometKit
import SwiftUI

// A subagent on its own screen: what it is, its task, the subagents it started and its steps. It has no composer.
struct SubagentView: View {
    let store: CometStore
    let tabId: String
    let subagentId: String
    let onOpen: (String) -> Void
    let onBack: () -> Void

    var body: some View {
        let tab = store.tabs.first { $0.id == tabId }
        let subagent = store.session(for: tabId).subagent(subagentId)
        Group {
            if let tab {
                SubagentDetail(store: store, tab: tab, subagentId: subagentId, onOpen: onOpen)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            PushedHeader(backLabel: "Back", onBack: onBack) { fills in
                HeaderTitle(title: subagent?.description.oneLine ?? "Subagent", subtitle: subagent.map { "Subagent · \($0.state.label)" } ?? "Subagent", fills: fills)
                    .cometGlass(in: .capsule)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
            } trailing: {
                if let tab, let subagent, store.canStopSubagent(subagent, in: tab) {
                    GlassCircleButton(systemImage: "stop.fill", label: "Stop Subagent") { store.stopSubagent(tabId: tabId, id: subagentId) }
                }
            }
            .background { GroundFade(edge: .top) }
        }
        .toolbar(.hidden, for: .navigationBar)
        .background { EdgeSwipeBack().frame(width: 0, height: 0) }
    }
}

// The wide layout opens a subagent beside its row in Space details, as the Mac does. Another one shows in its place.
struct SubagentPopover: View {
    private static let size = CGSize(width: 400, height: 520)

    let store: CometStore
    let tab: TabInfo
    @State var subagentId: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let subagent = store.session(for: tab.id).subagent(subagentId) {
                HStack(alignment: .top, spacing: 14) {
                    SubagentMark(subagent: subagent, tab: tab, size: 24)
                    Text(subagent.description.oneLine)
                        .cometFont(16, weight: .semibold)
                        .tracking(-0.24)
                        .foregroundStyle(CometTheme.fg)
                        .padding(.vertical, 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if store.canStopSubagent(subagent, in: tab) {
                        Button {
                            store.stopSubagent(tabId: tab.id, id: subagent.id)
                        } label: {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(CometTheme.fg)
                                .frame(width: 30, height: 30)
                                .background(CometTheme.fill2, in: Circle())
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .hoverEffect(.highlight)
                        .accessibilityLabel("Stop Subagent")
                    }
                }
                .padding(.horizontal, ThreadMetrics.inset)
                .padding(.top, 18)
            }
            SubagentDetail(store: store, tab: tab, subagentId: subagentId, titled: false) { subagentId = $0 }
                .id(subagentId)
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .presentationCompactAdaptation(.popover)
    }
}

private struct SubagentDetail: View {
    private static let spacing: CGFloat = 6

    let store: CometStore
    let tab: TabInfo
    let subagentId: String
    // The header of a screen cuts a long title, so it reads in full here.
    var titled = true
    let onOpen: (String) -> Void
    @State private var wholeTask = false
    @State private var open: [String: Bool] = [:]
    @Environment(\.openTarget) private var openTarget

    var body: some View {
        let session = store.session(for: tab.id)
        Group {
            if let subagent = session.subagent(subagentId) {
                content(subagent, in: session)
            } else {
                // The core drops an agent's own subagent once a new turn starts, and a reconnect drops each one until the core sends it again.
                CenteredMessage(title: "No subagent", message: "This subagent is no longer in the thread.")
            }
        }
        .task(id: session.needsLoad(subagent: subagentId)) { store.loadSubagent(tabId: tab.id, id: subagentId) }
    }

    private func content(_ subagent: Subagent, in session: TabSessionState) -> some View {
        let started = session.allSubagents.tree(under: subagentId)
        return ScrollView {
            VStack(alignment: .leading, spacing: Self.spacing) {
                if titled {
                    Text(subagent.description.oneLine)
                        .cometFont(20, weight: .semibold)
                        .tracking(-0.35)
                        .foregroundStyle(CometTheme.fg)
                        .padding(.horizontal, 2)
                        .padding(.bottom, Self.spacing)
                }
                SubagentFacts(store: store, tab: tab, subagent: subagent, onOpen: onOpen)
                    .padding(.vertical, Self.spacing)
                if let prompt = subagent.prompt {
                    SubagentTask(prompt: prompt, whole: $wholeTask)
                        .padding(.vertical, Self.spacing)
                }
                if !started.isEmpty {
                    SheetGroup(label: started.all.heading) {
                        SubagentTree(nodes: started) { SubagentRow(store: store, tab: tab, node: $0, onOpen: onOpen) }
                    }
                    .padding(.vertical, Self.spacing)
                }
                if subagent.items == nil {
                    note(session.subagentLoads[subagentId]?.error ?? "Loading the steps…")
                } else {
                    steps(of: subagent)
                }
            }
            // Every row spans the scroll view, as in the thread, so the steps never scroll sideways.
            .padding(.horizontal, ThreadMetrics.inset)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, titled ? 12 : 4)
            .padding(.bottom, 24)
        }
        .environment(\.sheetGroupFill, CometTheme.fill)
        .environment(\.stepsEnded, !subagent.isRunning)
        .environment(\.assetContext, AssetContext(store: store, project: tab.project))
        .linksOpenTargets()
        .environment(\.openTarget) { openTarget?($0.inside(subagent.dir)) }
        // Follows the newest step while the subagent runs, as the Mac app's popover does, but not from a task being read.
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(wholeTask ? .top : .bottom, for: .sizeChanges)
        .scrollEdgeEffectStyle(.soft, for: .top)
    }

    @ViewBuilder
    private func steps(of subagent: Subagent) -> some View {
        let steps = subagent.steps
        ForEach(steps) { item in
            if case .error(_, let message) = item {
                words(message, color: CometTheme.red)
            } else {
                ThreadItemView(item: item, open: { $open[$0] }, onReview: nil, onAction: nil) { _, _ in }
            }
        }
        if let ending = subagent.ending {
            switch subagent.state {
            case .needsYou: now(ending) { Circle().fill(CometTheme.amber).frame(width: 9, height: 9) }
            case .running: now(ending) { Spinner(size: .small) }
            case .failed: words(ending, color: CometTheme.red)
            case .done, .stopped: words(ending, color: CometTheme.fg)
            }
        } else if steps.isEmpty {
            note("No steps yet.")
        }
    }

    private func now(_ text: String, @ViewBuilder mark: () -> some View) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            mark().cometWidth(16, scalingWith: 13)
            Text(text)
                .cometFont(ThreadMetrics.stepSize)
                .foregroundStyle(CometTheme.fg)
        }
        .padding(.vertical, 5)
    }

    private func words(_ text: String, color: Color) -> some View {
        Text(text)
            .cometFont(ThreadMetrics.bodySize)
            .foregroundStyle(color)
            .textSelection(.enabled)
            .padding(.top, 8)
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .cometFont(ThreadMetrics.stepSize)
            .foregroundStyle(CometTheme.fg3)
    }
}
