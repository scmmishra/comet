import CometKit
import SwiftUI

// The one place to change a thread's agent, model, effort and mode. Another agent's tab changes nothing until a model
// is picked. In a thread, that pick hands the thread over, so the sheet says so first. A new thread hides the note.
// The wide layout shows the same choices in a popover on the composer's chip, with no title.
struct ModelSheet: View {
    enum HandOver {
        case none
        case note
        case agentWorks
        case subagentsWork
    }

    enum Presentation {
        case sheet
        case popover
    }

    private static let popoverWidth: CGFloat = 380
    private static let popoverMaxHeight: CGFloat = 600

    @Environment(\.dismiss) private var dismiss
    let agents: [AgentInfo]
    let choice: ModelChoice
    let handOver: HandOver
    var presentation = Presentation.sheet
    let onOpen: () -> Void
    let onPick: (AgentId, String) -> Void
    let onEffort: (String?) -> Void
    let onFast: (Bool) -> Void
    let onMode: (PermissionMode) -> Void

    @State private var viewing: AgentId
    @State private var showOlder: Bool
    @State private var headerHeight: CGFloat = 120
    @State private var contentHeight: CGFloat = 300

    init(
        agents: [AgentInfo], choice: ModelChoice, viewing: AgentId? = nil, handOver: HandOver, presentation: Presentation = .sheet, onOpen: @escaping () -> Void = {},
        onPick: @escaping (AgentId, String) -> Void, onEffort: @escaping (String?) -> Void, onFast: @escaping (Bool) -> Void = { _ in }, onMode: @escaping (PermissionMode) -> Void
    ) {
        self.agents = agents
        self.choice = choice
        self.handOver = handOver
        self.presentation = presentation
        self.onOpen = onOpen
        self.onPick = onPick
        self.onEffort = onEffort
        self.onFast = onFast
        self.onMode = onMode
        let viewing = viewing ?? choice.agent
        _viewing = State(initialValue: viewing)
        // As on the Mac, the sheet opens with the older models shown when the thread runs one of them.
        let current = agents.first { $0.id == choice.agent }?.model(choice.model)
        _showOlder = State(initialValue: viewing == choice.agent && current?.isOlder == true)
    }

    @Environment(\.sheetGroupFill) private var groupFill

    private var agent: AgentInfo? { agents.first { $0.id == viewing } }
    private var own: Bool { viewing == choice.agent }
    private var current: ModelOption? { agents.first { $0.id == choice.agent }?.model(choice.model) }

    var body: some View {
        switch presentation {
        case .sheet:
            choices
                .frame(maxHeight: .infinity, alignment: .top)
                .background(CometTheme.sheet)
                .presentationDetents([.height(headerHeight + contentHeight)])
                .presentationDragIndicator(.visible)
                .presentationCornerRadius(34)
        case .popover:
            choices
                .environment(\.sheetGroupFill, CometTheme.fill)
                .frame(width: Self.popoverWidth, height: min(headerHeight + contentHeight, Self.popoverMaxHeight))
                .presentationCompactAdaptation(.popover)
        }
    }

    // The title and the agent tabs stay put. The rest scrolls once the sheet reaches the top of the screen.
    private var choices: some View {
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
        .animation(.snappy(duration: 0.25), value: viewing)
        .onChange(of: viewing) { showOlder = false }
        .task { onOpen() }
    }

    private var header: some View {
        VStack(spacing: 14) {
            if presentation == .sheet {
                ZStack {
                    Text("Model")
                        .cometFont(17, weight: .semibold)
                        .foregroundStyle(CometTheme.fg)
                    HStack {
                        Spacer()
                        GlassCircleButton(systemImage: "xmark", label: "Close", size: 32, iconSize: 14) { dismiss() }
                    }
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
        let blocked = !own && (handOver == .agentWorks || handOver == .subagentsWork)
        let shown = agent.models(showingOlder: showOlder)
        VStack(spacing: 0) {
            if agent.models.isEmpty {
                Text("Loading models…")
                    .cometFont(15)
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
                    .cometFont(15)
                    .foregroundStyle(CometTheme.fg2)
                    .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                    .padding(.horizontal, 16)
                    .contentShape(Rectangle())
                    .buttonStyle(.plain)
                    .overlay(alignment: .top) { Hairline().padding(.leading, 16) }
            }
        }
        .background(groupFill, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .opacity(blocked ? 0.5 : 1)
        if own {
            VStack(spacing: 0) {
                if let option = current, !option.efforts.isEmpty {
                    effort(option)
                    Hairline().padding(.leading, 16)
                }
                if let option = current, option.fast {
                    speed(option)
                    Hairline().padding(.leading, 16)
                }
                mode
            }
            .background(groupFill, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .padding(.top, 16)
        } else if let note = handOverNote(to: agent) {
            Text(note)
                .cometFont(13)
                .foregroundStyle(CometTheme.fg3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.top, 10)
        }
    }

    private func handOverNote(to agent: AgentInfo) -> String? {
        switch handOver {
        case .none: nil
        case .note: "Picking a model hands this thread over to \(agent.name). Its first message carries the transcript."
        case .agentWorks: "\(choice.agent.displayName) is working on this thread. Stop it to hand the thread to \(agent.name)."
        case .subagentsWork: "Subagents are working on this thread. Stop them to hand the thread to \(agent.name)."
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
                        .cometFont(16)
                        .foregroundStyle(CometTheme.fg)
                    if !option.subtitle.isEmpty {
                        Text(option.subtitle)
                            .cometFont(13)
                            .foregroundStyle(CometTheme.fg2)
                    }
                }
                .lineLimit(1)
                Spacer(minLength: 0)
                if picked {
                    Image(systemName: "checkmark")
                        .cometFont(16, weight: .semibold)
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

    private func speed(_ option: ModelOption) -> some View {
        let fast = choice.isFast(of: option)
        return Menu {
            Toggle("Standard", isOn: Binding(get: { !fast }, set: { _ in onFast(false) }))
            Toggle(isOn: Binding(get: { fast }, set: { _ in onFast(true) })) {
                Label("Fast", systemImage: "bolt.fill")
            }
        } label: {
            settingRow("Speed", value: fast ? "Fast" : "Standard", bolt: fast)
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

    private func settingRow(_ title: String, value: String, bolt: Bool = false) -> some View {
        HStack(spacing: 6) {
            Text(title)
                .cometFont(16)
                .foregroundStyle(CometTheme.fg)
                .layoutPriority(1)
            Spacer(minLength: 16)
            if bolt {
                Image(systemName: "bolt.fill")
                    .cometFont(12, weight: .semibold)
                    .foregroundStyle(CometTheme.amber)
                    .accessibilityHidden(true)
            }
            Text(value)
                .cometFont(16)
                .foregroundStyle(CometTheme.fg2)
                .lineLimit(1)
            Image(systemName: "chevron.up.chevron.down")
                .cometFont(12, weight: .medium)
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
                .cometFont(19, weight: .semibold)
                .tracking(-0.4)
                .foregroundStyle(CometTheme.fg)
                .padding(.top, 12)
            if let problem = agent?.problem ?? (agent == nil ? "Comet lists the agents once it connects to your Mac." : nil) {
                Text(problem)
                    .cometFont(15)
                    .foregroundStyle(CometTheme.fg2)
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .padding(.top, 44)
        .padding(.bottom, 14)
    }
}

extension ModelSheet {
    // A thread's choices. Another agent's model hands the thread over, which waits until the agent and
    // the subagents stop.
    init(store: CometStore, tab: TabInfo, viewing: AgentId? = nil, presentation: Presentation = .sheet) {
        let tabId = tab.id, session = store.session(for: tab.id)
        self.init(
            agents: store.agents(in: tab.project),
            choice: store.modelChoice(for: tab),
            viewing: viewing ?? Self.sceneAgent,
            handOver: session.busy ? .agentWorks : session.canStop ? .subagentsWork : .note,
            presentation: presentation,
            onOpen: { store.requestModels(project: tab.project) },
            onPick: { store.pickModel(tabId: tabId, agent: $0, model: $1) },
            onEffort: { store.setEffort(tabId: tabId, $0) },
            onFast: { store.setFast(tabId: tabId, $0) },
            onMode: { store.setPermissionMode(tabId: tabId, $0) }
        )
    }

    private static var sceneAgent: AgentId? {
        #if DEBUG
        DebugScene.current?.modelAgent
        #else
        nil
        #endif
    }

    // The new thread's choices. No thread exists yet, so nothing is handed over.
    init(newThread draft: NewThreadDraft, store: CometStore, viewing: AgentId? = nil, presentation: Presentation = .sheet) {
        self.init(
            agents: store.agents(in: draft.project),
            choice: draft.choice,
            viewing: viewing ?? Self.sceneAgent,
            handOver: .none,
            presentation: presentation,
            onOpen: { if let project = draft.project { store.requestModels(project: project) } },
            onPick: { store.pickNewThreadModel(agent: $0, model: $1) },
            onEffort: store.setNewThreadEffort,
            onFast: store.setNewThreadFast,
            onMode: store.setNewThreadMode
        )
    }
}
