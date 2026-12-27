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
        if let trigger, !settled {
            switch trigger.kind {
            case .file:
                FilePicker(projectName: projectName, query: query, results: files, selected: selectedRow, onPick: pickFile)
            case .command:
                CommandPicker(sections: sections, query: query, selected: selectedRow, onPick: pick)
            }
        }
    }

    var isOpen: Bool { trigger != nil && !settled }

    private var rowCount: Int {
        switch trigger?.kind {
        case .file: files.paths.count
        case .command: sections.reduce(0) { $0 + $1.commands.count }
        case nil: 0
        }
    }

    private var selectedRow: Int { draft.selectedRow(among: rowCount) }

    func move(by step: Int) {
        draft.moveSelection(by: step, among: rowCount)
    }

    func close() {
        draft.closeList()
    }

    private var files: FileResults { store.fileResults(project: project, query: query) }

    // A Comet command never goes to the agent as text, so one typed in full keeps its list for Return to run it.
    private var settled: Bool {
        switch trigger?.kind {
        case .file:
            return trigger?.settles(files.paths) == true
        case .command:
            let matches = sections.flatMap(\.commands)
            guard case .skill = matches.first else { return false }
            return trigger?.settles(matches.map(\.name)) == true
        case nil:
            return true
        }
    }

    struct FetchKey: Equatable {
        let project: String
        let trigger: ComposerTrigger?
    }

    var fetchKey: FetchKey { FetchKey(project: project, trigger: trigger) }

    // The composer runs this each time `fetchKey` changes.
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

    // Return picks the selected row of an open list, the top one until the arrow keys move it, as on the Mac. With no
    // list open, Return goes on to the field.
    func pickSelected() -> Bool {
        guard !settled else { return false }
        switch trigger?.kind {
        case .file:
            guard files.paths.indices.contains(selectedRow) else { return false }
            pickFile(files.paths[selectedRow])
        case .command:
            let commands = sections.flatMap(\.commands)
            guard commands.indices.contains(selectedRow) else { return false }
            pick(commands[selectedRow])
        case nil:
            return false
        }
        return true
    }

    private func pickFile(_ path: String) {
        draft.complete(with: ComposerDraft.mention(path))
    }

    func pick(_ command: CommandSuggestion) {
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
    // the thread. Only the list takes taps, and a tap beside it still reaches the thread. The wide layout's new thread
    // sits high in its column, so its list floats below it.
    func floating(_ list: TriggerList?, shown: Bool, below: Bool = false) -> some View {
        overlay(alignment: below ? .bottom : .top) {
            ZStack {
                if shown, let list { list }
            }
            .alignmentGuide(below ? .bottom : .top) { below ? $0[.top] - TriggerList.gap : $0[.bottom] + TriggerList.gap }
        }
    }
}
