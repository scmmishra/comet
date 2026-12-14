import CometKit
import SwiftUI

// The list a trigger in the composer opens: files for `@`, commands for `/`. A thread and a new thread share it.
struct TriggerList: View {
    nonisolated static let gap: CGFloat = 8

    let store: CometStore
    let project: String
    let agent: AgentId
    let commands: [CometCommand]
    @Binding var draft: ComposerDraft
    let onCommand: (CometCommand) -> Void

    private var trigger: ComposerTrigger? { draft.trigger }
    private var query: String { trigger?.query ?? "" }
    private var projectName: String { URL(fileURLWithPath: project).lastPathComponent }

    var pickedSkill: Skill? { draft.pickedSkill(in: store.skills(project: project, agent: agent)) }

    var body: some View {
        switch trigger?.kind {
        case .file:
            FilePicker(projectName: projectName, query: query, results: store.fileResults(project: project, query: query), onPick: pickFile)
        case .command:
            CommandPicker(sections: sections, query: query, onPick: pickCommand)
        case nil:
            if let pickedSkill {
                CommandPicker(sections: [CommandSection(title: "", commands: [.skill(pickedSkill)])], query: "")
            }
        }
    }

    // The composer runs this each time the trigger changes.
    func fetch() {
        guard let trigger else { return }
        switch trigger.kind {
        case .file: store.searchFiles(project: project, query: trigger.query)
        case .command: store.requestSkills(project: project)
        }
    }

    private var sections: [CommandSection] {
        guard let trigger else { return [] }
        return store.commandSections(project: project, agent: agent, commands: commands, trigger: trigger)
    }

    // Return picks the top row of an open list, as on the Mac.
    func pickFirst() -> Bool {
        switch trigger?.kind {
        case .file:
            guard let path = store.fileResults(project: project, query: query).paths.first else { return false }
            pickFile(path)
        case .command:
            guard let command = sections.first?.commands.first else { return false }
            pickCommand(command)
        case nil:
            return false
        }
        return true
    }

    private func pickFile(_ path: String) {
        draft.complete(with: ComposerDraft.mention(path))
    }

    private func pickCommand(_ command: CommandSuggestion) {
        switch command {
        case .skill(let skill):
            draft.complete(with: "/\(skill.name)")
        case .comet(let comet):
            draft.removeTrigger()
            onCommand(comet)
        }
    }
}

extension View {
    // The list floats above the composer and the cards docked on it, so opening or closing it neither moves nor resizes
    // the thread. Only the list takes taps, and a tap beside it still reaches the thread.
    func floatingAbove(_ list: TriggerList?, shown: Bool) -> some View {
        overlay(alignment: .top) {
            ZStack {
                if shown, let list { list }
            }
            .alignmentGuide(.top) { $0[.bottom] + TriggerList.gap }
        }
    }
}
