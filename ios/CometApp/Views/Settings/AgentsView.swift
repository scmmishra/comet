import CometKit
import SwiftUI

// What a new thread starts with, and the agents Comet runs on the Mac.
struct AgentsView: View {
    let store: CometStore

    var body: some View {
        List {
            if let threads = store.settings?.threads {
                Section {
                    SettingsMenuRow(title: "Default agent", value: store.agentName(threads.agent)) {
                        ForEach(store.agents) { agent in
                            SettingsChoice(title: agent.name, isOn: agent.id == threads.agent) { store.setDefaultAgent(agent.id) }
                        }
                    }
                    SettingsMenuRow(title: "Follow-ups", value: Self.label(threads.followUp)) {
                        ForEach([FollowUp.steer, .queue], id: \.self) { followUp in
                            SettingsChoice(title: Self.label(followUp), isOn: followUp == threads.followUp) { store.setDefaultFollowUp(followUp) }
                        }
                    }
                } footer: {
                    Text("A new thread starts on the default agent. A follow-up you send while an agent works steers the running turn, or waits until it ends.")
                }
                .disabled(!store.canSend)
                .listRowBackground(CometTheme.card2)
            }
            Section {
                if store.agents.isEmpty {
                    Text("Comet lists the agents once it connects to your Mac.")
                        .cometFont(15)
                        .foregroundStyle(CometTheme.fg2)
                }
                ForEach(store.agents) { agent in
                    NavigationLink(value: SettingsPage.agent(agent.id)) {
                        row(agent)
                    }
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage("Agents")
    }

    private func row(_ agent: AgentInfo) -> some View {
        HStack(spacing: 12) {
            AgentTile(agent: agent.id, size: 30)
            VStack(alignment: .leading, spacing: 1) {
                Text(agent.name)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Text(detail(agent))
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg2)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private func detail(_ agent: AgentInfo) -> String {
        guard agent.isReady else { return agent.stateSentence }
        if agent.canUpdate { return "Update available" }
        guard let choice = store.defaultChoice(of: agent.id) else { return agent.stateSentence }
        return agent.model(choice.model)?.name ?? choice.model
    }

    private static func label(_ followUp: FollowUp) -> String {
        switch followUp {
        case .steer: "Steer"
        case .queue: "Queue"
        }
    }
}
