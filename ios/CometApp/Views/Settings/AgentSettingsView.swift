import CometKit
import SwiftUI

// One agent: what it still needs, its version, and the model, effort and mode a new thread on it starts with.
struct AgentSettingsView: View {
    let store: CometStore
    let id: AgentId

    var body: some View {
        List {
            if let agent = store.agent(id) {
                if let setup = agent.setup {
                    Section { self.setup(setup, of: agent) }
                        .listRowBackground(CometTheme.card2)
                }
                if let version = agent.versionLine {
                    Section { self.version(version, of: agent) }
                        .listRowBackground(CometTheme.card2)
                }
                if let choice = store.defaultChoice(of: id) {
                    Section {
                        defaults(choice, on: agent)
                    } header: {
                        Text("New threads")
                    } footer: {
                        Text("What a new \(agent.name) thread starts with. You can change it in the thread.")
                    }
                    .disabled(!store.canSend)
                    .listRowBackground(CometTheme.card2)
                } else if agent.setup == nil {
                    Text(agent.stateSentence)
                        .cometFont(15)
                        .foregroundStyle(CometTheme.fg2)
                        .listRowBackground(CometTheme.card2)
                }
            }
        }
        .settingsPage(store.agentName(id))
    }

    private func setup(_ setup: AgentSetup, of agent: AgentInfo) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(agent.stateSentence)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Text(setup.hint)
                    .cometFont(14)
                    .foregroundStyle(CometTheme.fg2)
                if let problem = setup.problem {
                    Text(problem)
                        .cometFont(13)
                        .foregroundStyle(CometTheme.fg3)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            switch setup.action {
            case .install: button("Install", primary: true) { store.installAgent(agent.id) }
            case .cancel: button("Cancel") { store.cancelAgent(agent.id) }
            case nil: EmptyView()
            }
        }
        .padding(.vertical, 4)
    }

    private func version(_ line: String, of agent: AgentInfo) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Version")
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Text(line)
                    .cometFont(14)
                    .foregroundStyle(CometTheme.fg2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if agent.isUpdating {
                button("Updating…") {}.disabled(true)
            } else if agent.canUpdate {
                button("Update", primary: true) { store.updateAgent(agent.id) }
            }
        }
        .padding(.vertical, 4)
    }

    private func button(_ title: String, primary: Bool = false, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .buttonStyle(MiniButtonStyle(primary: primary))
            .disabled(!store.canSend)
            .opacity(store.canSend ? 1 : 0.45)
            .fixedSize()
    }

    @ViewBuilder
    private func defaults(_ choice: ModelChoice, on agent: AgentInfo) -> some View {
        let option = agent.model(choice.model)
        SettingsMenuRow(title: "Model", value: option?.name ?? choice.model) {
            models(agent.models(showingOlder: false), chosen: choice.model)
            if agent.hasOlderModels {
                Menu("Older models") { models(agent.models.filter(\.isOlder), chosen: choice.model) }
            }
        }
        if let option, !option.efforts.isEmpty {
            // As on the Mac, the first entry clears the effort, so the model's own default applies.
            SettingsMenuRow(title: "Effort", value: choice.shownEffort(of: option).map(ModelOption.effortLabel) ?? "Default") {
                SettingsChoice(title: "Default", detail: option.defaultEffort.map(ModelOption.effortLabel), isOn: choice.effort == nil) { store.setDefaultEffort(nil, of: id) }
                ForEach(option.efforts, id: \.self) { effort in
                    SettingsChoice(title: ModelOption.effortLabel(effort), isOn: choice.effort == effort) { store.setDefaultEffort(effort, of: id) }
                }
            }
        }
        SettingsMenuRow(title: "Mode", value: choice.permissionMode.displayName) {
            ForEach(ModelChoice.modes(for: option)) { mode in
                SettingsChoice(title: mode.displayName, detail: mode.summary, isOn: mode == choice.permissionMode) { store.setDefaultMode(mode, of: id) }
            }
        }
    }

    private func models(_ options: [ModelOption], chosen: String) -> some View {
        ForEach(options) { option in
            SettingsChoice(title: option.label, detail: option.subtitle, isOn: option.value == chosen) { store.setDefaultModel(option.value, of: id) }
        }
    }
}
