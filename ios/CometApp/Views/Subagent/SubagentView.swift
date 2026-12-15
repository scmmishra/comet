import CometKit
import SwiftUI

// A subagent's steps on their own screen, as the Mac app's subagent popover shows them. It has no composer.
struct SubagentView: View {
    let store: CometStore
    let tabId: String
    let subagentId: String
    let onBack: () -> Void

    private var subagent: Subagent? { store.session(for: tabId).subagent(subagentId) }

    var body: some View {
        SubagentSteps(store: store, tabId: tabId, subagentId: subagentId)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(CometTheme.ground.ignoresSafeArea())
            .safeAreaBar(edge: .top, spacing: 0) {
                PushedHeader(
                    title: subagent?.description.oneLine ?? "Subagent",
                    subtitle: subagent.map { "Subagent · \($0.state.label)" } ?? "Subagent",
                    backLabel: "Thread",
                    onBack: onBack
                )
                .background { GroundFade(edge: .top) }
            }
            .toolbar(.hidden, for: .navigationBar)
            .background { EdgeSwipeBack().frame(width: 0, height: 0) }
    }
}

// The wide layout opens a subagent beside its row in Space details, as the Mac does. Its title tops the steps.
struct SubagentPopover: View {
    private static let size = CGSize(width: 400, height: 520)

    let store: CometStore
    let tab: TabInfo
    let subagentId: String

    private var subagent: Subagent? { store.session(for: tab.id).subagent(subagentId) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let subagent {
                HStack(spacing: 10) {
                    SubagentMark(state: subagent.state, agent: subagent.agent ?? tab.agent, size: 24)
                    Text(subagent.description.oneLine)
                        .font(.system(size: 16, weight: .semibold))
                        .tracking(-0.24)
                        .foregroundStyle(CometTheme.fg)
                        .lineLimit(1)
                }
                .padding(.horizontal, ThreadMetrics.inset)
                .padding(.top, 18)
            }
            SubagentSteps(store: store, tabId: tab.id, subagentId: subagentId, top: 4)
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .presentationCompactAdaptation(.popover)
    }
}

// What a subagent did, newest at the end, with who runs it and its task on top.
struct SubagentSteps: View {
    private static let stepSpacing: CGFloat = 6

    let store: CometStore
    let tabId: String
    let subagentId: String
    var top: CGFloat = 12

    private var subagent: Subagent? { store.session(for: tabId).subagent(subagentId) }

    var body: some View {
        if let subagent {
            steps(of: subagent)
        } else {
            // A new turn drops a finished subagent, and a reconnect drops each one until the core sends it again.
            CenteredMessage(title: "No subagent", message: "This subagent is no longer in the thread.")
        }
    }

    private func steps(of subagent: Subagent) -> some View {
        let steps = subagent.steps
        return ScrollView {
            VStack(alignment: .leading, spacing: Self.stepSpacing) {
                SubagentFacts(subagent: subagent, agentName: store.agentName)
                ForEach(steps) { item in
                    ThreadItemView(item: item, changesExpanded: .constant(false), onReview: nil) { _, _ in }
                }
                if steps.isEmpty {
                    Text("No steps yet.")
                        .font(.system(size: ThreadMetrics.stepSize))
                        .foregroundStyle(CometTheme.fg3)
                }
            }
            // Every row spans the scroll view, as in the thread, so the steps never scroll sideways.
            .padding(.horizontal, ThreadMetrics.inset)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, top)
            .padding(.bottom, 24)
        }
        .environment(\.stepsEnded, subagent.state != .running)
        // Follows the newest step while the subagent runs, as the Mac app's popover does.
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollEdgeEffectStyle(.soft, for: .top)
    }
}
