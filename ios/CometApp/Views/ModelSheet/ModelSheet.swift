import CometKit
import SwiftUI

// The one place to change a thread's agent, model, effort and mode. Another agent's tab changes nothing until a model
// is picked. In a thread, that pick hands the thread over, so the sheet says so first. A new thread hides the note.
struct ModelSheet: View {
    enum HandOver {
        case none
        case note
        case blocked
    }

    @Environment(\.dismiss) private var dismiss
    let agents: [AgentInfo]
    let choice: ModelChoice
    let handOver: HandOver
    let onPick: (AgentId, String) -> Void
    let onEffort: (String?) -> Void
    let onMode: (PermissionMode) -> Void

    @State private var viewing: AgentId
    @State private var showOlder: Bool
    @State private var headerHeight: CGFloat = 120
    @State private var contentHeight: CGFloat = 300

    init(agents: [AgentInfo], choice: ModelChoice, viewing: AgentId? = nil, handOver: HandOver, onPick: @escaping (AgentId, String) -> Void, onEffort: @escaping (String?) -> Void, onMode: @escaping (PermissionMode) -> Void) {
        self.agents = agents
        self.choice = choice
        self.handOver = handOver
        self.onPick = onPick
        self.onEffort = onEffort
        self.onMode = onMode
        let viewing = viewing ?? choice.agent
        _viewing = State(initialValue: viewing)
        // As on the Mac, the sheet opens with the older models shown when the thread runs one of them.
        let current = agents.first { $0.id == choice.agent }?.model(choice.model)
        _showOlder = State(initialValue: viewing == choice.agent && current?.isOlder == true)
    }

    private var agent: AgentInfo? { agents.first { $0.id == viewing } }
    private var own: Bool { viewing == choice.agent }
    private var current: ModelOption? { agents.first { $0.id == choice.agent }?.model(choice.model) }

    // The title and the agent tabs stay put. The rest scrolls once the sheet reaches the top of the screen.
    var body: some View {
        VStack(spacing: 0) {
            header
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headerHeight = $0 }
            ScrollView {
                Group {
                    if let agent, agent.isReady || !agent.models.isEmpty {
                        models(agent)
                    } else {
                        notReady
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 20)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(CometTheme.sheet)
        .presentationDetents([.height(headerHeight + contentHeight)])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .animation(.snappy(duration: 0.25), value: viewing)
        .onChange(of: viewing) { showOlder = false }
    }

    private var header: some View {
        VStack(spacing: 14) {
            ZStack {
                Text("Model")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                HStack {
                    Spacer()
                    GlassCircleButton(systemImage: "xmark", label: "Close", size: 32, iconSize: 14) { dismiss() }
                }
            }
            Picker("Agent", selection: $viewing) {
                ForEach(AgentId.allCases) { id in
                    Text(agents.first { $0.id == id }?.name ?? id.displayName).tag(id)
                }
            }
            .pickerStyle(.segmented)
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 14)
    }

    @ViewBuilder
    private func models(_ agent: AgentInfo) -> some View {
        let blocked = !own && handOver == .blocked
        let shown = agent.models(showingOlder: showOlder)
        VStack(spacing: 0) {
            if agent.models.isEmpty {
                Text("Loading models…")
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
            }
            ForEach(Array(shown.enumerated()), id: \.element.id) { index, option in
                modelRow(option, on: agent, divided: index > 0)
                    .disabled(blocked)
            }
            if !showOlder && agent.hasOlderModels {
                Button("Show older models") { showOlder = true }
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg2)
                    .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                    .padding(.horizontal, 16)
                    .contentShape(Rectangle())
                    .buttonStyle(.plain)
                    .overlay(alignment: .top) { Hairline().padding(.leading, 16) }
            }
        }
        .background(CometTheme.card2, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .opacity(blocked ? 0.5 : 1)
        if own {
            VStack(spacing: 0) {
                if let option = current, !option.efforts.isEmpty {
                    effort(option)
                    Hairline().padding(.leading, 16)
                }
                mode
            }
            .background(CometTheme.card2, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .padding(.top, 16)
        } else if handOver != .none {
            Text(blocked
                ? "\(choice.agent.displayName) is working on this thread. Stop it to hand the thread to \(agent.name)."
                : "Picking a model hands this thread over to \(agent.name). Its first message carries the transcript.")
                .font(.system(size: 13))
                .foregroundStyle(CometTheme.fg3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.top, 10)
        }
    }

    private func modelRow(_ option: ModelOption, on agent: AgentInfo, divided: Bool) -> some View {
        let picked = own && option.value == choice.model
        return Button {
            onPick(agent.id, option.value)
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(option.label)
                        .font(.system(size: 16))
                        .foregroundStyle(CometTheme.fg)
                    if !option.subtitle.isEmpty {
                        Text(option.subtitle)
                            .font(.system(size: 13))
                            .foregroundStyle(CometTheme.fg2)
                    }
                }
                .lineLimit(1)
                Spacer(minLength: 0)
                if picked {
                    Image(systemName: "checkmark")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(CometTheme.accent)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(picked ? .isSelected : [])
        .overlay(alignment: .top) {
            if divided { Hairline().padding(.leading, 16) }
        }
    }

    // As on the Mac, the first entry clears the effort, so the model's own default applies.
    private func effort(_ option: ModelOption) -> some View {
        Menu {
            Toggle(isOn: Binding(get: { choice.effort == nil }, set: { _ in onEffort(nil) })) {
                Text("Default")
                if let effort = option.defaultEffort {
                    Text(ModelOption.effortLabel(effort))
                }
            }
            ForEach(option.efforts, id: \.self) { effort in
                Toggle(ModelOption.effortLabel(effort), isOn: Binding(get: { choice.effort == effort }, set: { _ in onEffort(effort) }))
            }
        } label: {
            settingRow("Effort", value: choice.shownEffort(of: option).map(ModelOption.effortLabel) ?? "Default")
        }
    }

    private var mode: some View {
        Menu {
            ForEach(ModelChoice.modes(for: current)) { mode in
                Toggle(isOn: Binding(get: { mode == choice.permissionMode }, set: { _ in onMode(mode) })) {
                    Text(mode.displayName)
                    Text(mode.summary)
                }
            }
        } label: {
            settingRow("Mode", value: choice.permissionMode.displayName)
        }
    }

    private func settingRow(_ title: String, value: String) -> some View {
        HStack(spacing: 6) {
            Text(title)
                .font(.system(size: 16))
                .foregroundStyle(CometTheme.fg)
                .layoutPriority(1)
            Spacer(minLength: 16)
            Text(value)
                .font(.system(size: 16))
                .foregroundStyle(CometTheme.fg2)
                .lineLimit(1)
            Image(systemName: "chevron.up.chevron.down")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(CometTheme.fg3)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(minHeight: 50)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), \(value)")
    }

    private var notReady: some View {
        VStack(spacing: 4) {
            AgentTile(agent: viewing, size: 52)
            Text(agent?.stateSentence ?? "Waiting for your Mac")
                .font(.system(size: 19, weight: .semibold))
                .tracking(-0.4)
                .foregroundStyle(CometTheme.fg)
                .padding(.top, 12)
            if let problem = agent?.problem ?? (agent == nil ? "Comet lists the agents once it connects to your Mac." : nil) {
                Text(problem)
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg2)
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .padding(.top, 44)
        .padding(.bottom, 14)
    }
}
