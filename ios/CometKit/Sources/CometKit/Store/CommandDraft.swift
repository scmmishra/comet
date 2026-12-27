import Foundation

// A command, or a group that runs together, as the form edits it. The rules are the Mac's `commands_card::Draft`.
public struct CommandDraft: Sendable, Equatable, Identifiable {
    public struct Process: Sendable, Equatable, Identifiable {
        public let id = UUID()
        // The core knows a saved command by this. One that does not go back loses its terminal and what runs in it.
        let savedId: String?
        public var name = ""
        public var command = ""
    }

    public let id = UUID()
    public let project: String
    // The entry it changes. Nil for a new one.
    public let entry: CommandEntry?
    public var name: String
    public var processes: [Process]
    // The change this form sent last.
    var saveId: String?

    init(project: String, entry: CommandEntry? = nil) {
        self.project = project
        self.entry = entry
        name = entry?.name ?? ""
        processes = entry?.commands.map { Process(savedId: $0.id, name: $0.name, command: $0.command) } ?? [Process(savedId: nil)]
    }

    public var isGroup: Bool { processes.count > 1 }

    public var title: String {
        switch (entry != nil, isGroup) {
        case (true, true): "Edit Group"
        case (true, false): "Edit Command"
        case (false, _): "Add Command"
        }
    }

    public var isReady: Bool {
        !name.trimmed.isEmpty && processes.allSatisfy { !$0.command.trimmed.isEmpty && (!isGroup || !$0.name.trimmed.isEmpty) }
    }

    // One command takes the name of the form. As the first of a group it needs one of its own.
    public mutating func addProcess() {
        if processes.count == 1, processes[0].name.trimmed.isEmpty { processes[0].name = name.trimmed }
        processes.append(Process(savedId: nil))
    }

    public mutating func remove(_ process: Process) {
        guard isGroup else { return }
        processes.removeAll { $0.id == process.id }
    }

    func message(reqId: String) throws -> String {
        struct Payload: Encodable {
            struct Process: Encodable {
                let id: String?
                let name: String
                let command: String
            }

            let type = "commands.save"
            let project: String
            let name: String
            let processes: [Process]
            let replacing: [String]
            let reqId: String
        }
        return try OutboundMessage.encodeEncodable(Payload(
            project: project, name: name.trimmed,
            processes: processes.map { .init(id: $0.savedId, name: isGroup ? $0.name.trimmed : name.trimmed, command: $0.command.trimmed) },
            replacing: entry?.ids ?? [], reqId: reqId
        ))
    }
}

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

extension CommandEntry {
    var commands: [CommandInfo] {
        switch self {
        case .command(let command): [command]
        case .group(_, let members): members
        }
    }

    public var deleteQuestion: String {
        commands.count > 1 ? "Delete \(name) and its \(commands.count) commands?" : "Delete \(name)?"
    }
}

extension CometStore {
    public internal(set) subscript(commands project: String) -> ManagedList<CommandInfo> {
        get { projectCommands[project] ?? ManagedList() }
        set { projectCommands[project] = newValue }
    }

    public func addCommand(project: String) {
        commandDraft = CommandDraft(project: project)
    }

    public func editCommands(_ entry: CommandEntry, project: String) {
        commandDraft = CommandDraft(project: project, entry: entry)
    }

    public var isSavingCommands: Bool { commandDraft.map { self[commands: $0.project].runs($0.saveId) } ?? false }

    // Why the core did not take what the form holds.
    public var commandFormFailure: ManagedListFailure? {
        commandDraft.flatMap { self[commands: $0.project].failure(of: $0.saveId) }
    }

    public func saveCommands() {
        guard let draft = commandDraft, draft.isReady else { return }
        send(draft.project, draft.name, doing: "Saving…", fromForm: true, draft.message)
    }

    public func removeCommands(_ entry: CommandEntry, project: String) {
        send(project, entry.name, doing: "Deleting…", fromForm: commandDraft?.entry == entry) {
            try OutboundMessage.commandsRemove(project: project, ids: entry.ids, reqId: $0)
        }
    }

    // The form stays open until the core took the change.
    private func send(_ project: String, _ name: String, doing: String, fromForm: Bool, _ message: @escaping (String) throws -> String) {
        let reqId = change(\.[commands: project], name, doing: doing, message)
        guard fromForm else { return }
        if let reqId { commandDraft?.saveId = reqId } else if demoMode { commandDraft = nil }
    }

    func takeCommands(_ commands: [CommandInfo], project: String) {
        let running = self[commands: project].jobs
        take(\.[commands: project], commands, problem: nil)
        for job in running where !self[commands: project].runs(job.reqId) { closeForm(sent: job.reqId) }
    }

    // False for the answer to a request that changed no commands. The form shows its own failure.
    func settleCommands(reqId: String, failure: ManagedListFailure?) -> Bool {
        guard let project = projectCommands.first(where: { $0.value.runs(reqId) })?.key else { return false }
        let settled = self[commands: project].settle(reqId: reqId, failure: failure)
        if let failure {
            if commandDraft?.saveId != reqId { report(failure.message, detail: failure.detail) }
        } else {
            closeForm(sent: reqId)
        }
        return settled
    }

    // The core may have made the change and its answer never comes, so the form asks the user to look.
    func loseCommandChanges() {
        for reqId in projectCommands.values.flatMap(\.jobs).map(\.reqId) {
            _ = settleCommands(reqId: reqId, failure: .init(message: "The connection was lost before your Mac answered. Check the list, then save again."))
        }
    }

    private func closeForm(sent reqId: String) {
        if commandDraft?.saveId == reqId { commandDraft = nil }
    }
}
