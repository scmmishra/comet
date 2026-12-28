import CometKit
import SwiftUI

// The skills in the user's global skill folders on the Mac, by the repo they came from.
struct SkillsView: View {
    private enum Removal: Identifiable {
        case skill(SkillListing)
        case group(source: String, [SkillListing])

        var skills: [SkillListing] {
            switch self {
            case .skill(let skill): [skill]
            case .group(_, let skills): skills
            }
        }

        var id: String { skills.map(\.path).joined() }

        var question: String {
            switch self {
            case .group(let source, let skills) where skills.count > 1: "Remove \(skills.count) skills from \(source)?"
            default: "Remove \(skills.first?.name ?? "")?"
            }
        }
    }

    let store: CometStore
    @State private var removal: Removal?

    private var busy: Bool { !store.canSend || store.skillLibrary.isBusy }

    var body: some View {
        let status = ManagedListStatus(list: store.skillLibrary, connected: store.canSend, reading: "Reading the skills…", empty: "No skills yet.")
        let groups = SkillGroup.groups(store.skillLibrary.items ?? [])
        List {
            Group {
                Section {
                    SourceField(label: "Skill source", prompt: "owner/repo", list: store.skillLibrary, enabled: store.canSend) { store.addSkills($0) }
                    if groups.contains(where: { $0.source != nil }) {
                        Button("Update All") { store.updateSkills() }
                            .cometFont(16)
                            .disabled(busy)
                    }
                } header: {
                    Text("Install skills")
                } footer: {
                    Text("A GitHub owner/repo or a git URL. Add @name to install one skill of it. Every agent gets it.")
                }
                if status.isShown { Section { status } }
                ForEach(groups) { group in
                    Section {
                        ForEach(group.skills) { row($0) }
                    } header: {
                        header(group)
                    } footer: {
                        if group.source == nil { Text("You made these by hand, so Comet does not change them.") }
                    }
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage("Skills")
        .scrollDismissesKeyboard(.interactively)
        .task(id: store.canSend) { if store.canSend { store.loadSkills() } }
        .confirmationDialog(removal?.question ?? "", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }), titleVisibility: .visible, presenting: removal) { removal in
            Button("Remove", role: .destructive) { store.removeSkills(removal.skills) }
        } message: { _ in
            Text("No agent loads it after that, inside Comet or out.")
        }
    }

    private func header(_ group: SkillGroup) -> some View {
        HStack(spacing: 8) {
            Text(group.source ?? "Made by hand")
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 8)
            if let source = group.source {
                Menu {
                    Button("Update", systemImage: "arrow.clockwise") { store.updateSkills(from: source) }
                    Button("Remove All", systemImage: "trash", role: .destructive) { removal = .group(source: source, group.skills) }
                } label: {
                    Image(systemName: "ellipsis")
                        .cometFont(15, weight: .medium)
                        .frame(width: 30, height: 30)
                        .contentShape(Circle())
                }
                .disabled(busy)
                .accessibilityLabel("\(source) Actions")
            }
        }
    }

    @ViewBuilder
    private func row(_ skill: SkillListing) -> some View {
        if skill.source == nil {
            label(skill)
        } else {
            let missing = store.agents.filter { !skill.agents.contains($0.id) }
            Menu {
                ForEach(missing) { agent in
                    Button("Add to \(agent.name)", systemImage: "plus") { store.linkSkill(skill, to: agent.id) }
                }
                Button("Remove", systemImage: "trash", role: .destructive) { removal = .skill(skill) }
            } label: {
                label(skill)
            }
            .disabled(busy)
        }
    }

    private func label(_ skill: SkillListing) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(skill.name)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Text(skill.description.isEmpty ? store.displayPath(skill.path) : skill.description)
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg2)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
            Spacer(minLength: 8)
            if store.skillLibrary.jobs.contains(where: { $0.name == skill.name }) {
                Spinner(size: .small)
            } else {
                HStack(spacing: 6) {
                    ForEach(store.agents.filter { skill.agents.contains($0.id) }) { agent in
                        AgentGlyph(agent: agent.id, size: 14).foregroundStyle(agent.id.tint)
                    }
                }
            }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(skill.name), \(loaded(skill)). \(skill.description)")
    }

    private func loaded(_ skill: SkillListing) -> String {
        let names = store.agents.filter { skill.agents.contains($0.id) }.map(\.name)
        return names.isEmpty ? "no agent loads it" : "in \(names.formatted(.list(type: .and)))"
    }
}
