import Foundation

// A terminal the app can show: a shell of a tab, or the output of a project's command.
public struct TerminalReference: Sendable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let isCommand: Bool

    public init(id: String, title: String, isCommand: Bool) {
        self.id = id
        self.title = title
        self.isCommand = isCommand
    }
}

// What the core last said a terminal shows. The core sends the text only when it changed.
public struct TerminalScreen: Sendable, Equatable {
    public let id: String
    public internal(set) var cols = 0
    public internal(set) var running = false
    public internal(set) var text = ""
    // Why the core could not read it.
    public internal(set) var problem: String?
    var rev: Int?
    // The read not yet answered.
    var reqId: String?

    init(id: String) { self.id = id }

    public var isRead: Bool { rev != nil }
}

// The core's `terminal.screen`.
public struct TerminalAnswer: Decodable, Sendable, Equatable {
    let id: String
    let rev: Int
    let unchanged: Bool?
    let cols: Int
    let running: Bool
    let text: String
    let reqId: String?
}

extension CometStore {
    public var readsTerminals: Bool { demoMode || coreFeatures.contains(CometProtocol.terminalRead) }

    // Only the terminal on screen is kept, since one can hold half a megabyte.
    public func terminal(_ id: String) -> TerminalScreen? { shownTerminal?.id == id ? shownTerminal : nil }

    // Asks what a terminal shows for as long as its task runs. The core has no news to send of a terminal nobody opened.
    public func watchTerminal(_ id: String, every pause: Duration = .seconds(1)) async {
        while !Task.isCancelled {
            readTerminal(id)
            try? await Task.sleep(for: pause)
        }
    }

    func readTerminal(_ id: String) {
        if demoMode { return shownTerminal = DemoFixture.terminal(id) }
        var screen = terminal(id) ?? TerminalScreen(id: id)
        if screen.reqId == nil {
            let reqId = UUID().uuidString.lowercased(), rev = screen.rev
            if sendOutbound({ try OutboundMessage.terminalRead(id: id, rev: rev, reqId: reqId) }) { screen.reqId = reqId }
        }
        shownTerminal = screen
    }

    func takeTerminal(_ answer: TerminalAnswer) {
        guard var screen = terminal(answer.id), screen.reqId == answer.reqId else { return }
        screen.reqId = nil
        screen.problem = nil
        screen.rev = answer.rev
        screen.cols = answer.cols
        screen.running = answer.running
        if answer.unchanged != true { screen.text = answer.text }
        shownTerminal = screen
    }

    // False for the answer to a request that read no terminal.
    func failTerminal(reqId: String, message: String) -> Bool {
        guard shownTerminal?.reqId == reqId else { return false }
        shownTerminal?.reqId = nil
        shownTerminal?.problem = message
        return true
    }
}

extension OutboundMessage {
    static func terminalRead(id: String, rev: Int?, reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "terminal.read"
            let id: String
            let rev: Int?
            let reqId: String
        }
        return try encodeEncodable(Payload(id: id, rev: rev, reqId: reqId))
    }
}

extension TabInfo {
    // The commands a tab shows on the Mac have rows of their own.
    public var shells: [TerminalReference] {
        terminals.compactMap { terminal in
            guard case .object(let fields) = terminal, case .string(let id) = fields["id"], case .string(let title) = fields["title"], fields["command"] != .bool(true) else { return nil }
            return TerminalReference(id: id, title: title, isCommand: false)
        }
    }
}

extension CommandEntry {
    public var outputs: [TerminalReference] {
        commands.compactMap { command in command.terminal.map { TerminalReference(id: $0, title: command.name, isCommand: true) } }
    }
}
