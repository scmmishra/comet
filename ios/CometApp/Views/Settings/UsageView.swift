import CometKit
import SwiftUI

// Each agent's plan limits, as the agent reports them to the core on the Mac.
struct UsageView: View {
    let agents: [AgentInfo]

    var body: some View {
        List {
            ForEach(agents) { agent in
                Section {
                    TimelineView(.periodic(from: .now, by: 60)) { context in
                        PlanUsageCard(agent: agent, now: context.date)
                    }
                } footer: {
                    if agent.id == agents.last?.id {
                        Text("As each agent reports it.")
                    }
                }
                .listRowBackground(CometTheme.card2)
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(14)
        .scrollContentBackground(.hidden)
        .background(CometTheme.sheet)
        .navigationTitle("Usage")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct PlanUsageCard: View {
    let agent: AgentInfo
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                AgentTile(agent: agent.id, size: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(agent.name)
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(CometTheme.fg)
                    if agent.usage == nil, let problem = agent.usageProblem {
                        Text(problem)
                            .font(.system(size: 13))
                            .foregroundStyle(CometTheme.fg2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 8)
                if agent.usage != nil {
                    Text(agent.planTitle)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CometTheme.fg2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(CometTheme.fill, in: Capsule())
                }
            }
            if let usage = agent.usage {
                ForEach(usage.windows) { window in
                    UsageWindowRow(window: window, now: now)
                }
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }
}

private struct UsageWindowRow: View {
    let window: UsageWindow
    let now: Date

    private static let barHeight: CGFloat = 6

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(window.label)
                    .font(.system(size: 14))
                    .foregroundStyle(CometTheme.fg)
                Spacer(minLength: 8)
                Text("\(Int(window.percent.rounded()))%")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(window.level == .normal ? CometTheme.fg2 : tint)
                    .monospacedDigit()
                    .contentTransition(.numericText(value: window.percent))
            }
            Capsule()
                .fill(CometTheme.fill2)
                .frame(height: Self.barHeight)
                .overlay(alignment: .leading) {
                    GeometryReader { proxy in
                        Capsule()
                            .fill(tint)
                            .frame(width: max(Self.barHeight, proxy.size.width * window.fraction))
                    }
                }
                .clipShape(Capsule())
                .animation(.snappy(duration: 0.35), value: window.percent)
            if let reset = window.resetLabel(now: now) {
                Text(reset)
                    .font(.system(size: 12))
                    .foregroundStyle(CometTheme.fg3)
            }
        }
    }

    private var tint: Color {
        switch window.level {
        case .normal: CometTheme.accent
        case .high: CometTheme.amber
        case .full: CometTheme.red
        }
    }
}
