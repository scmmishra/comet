import Foundation

// Keys for a terminal's program, as the protocol's `encodePtyInput` frames them.
enum TerminalInput {
    private static let kind: UInt8 = 2
    static let enter = "\r"
    static let interrupt = "\u{3}"

    // Nil for an id the frame's one byte of length cannot hold.
    static func frame(id: String, _ keys: Data) -> Data? {
        let id = Data(id.utf8)
        guard (1...255).contains(id.count) else { return nil }
        return Data([kind, UInt8(id.count)]) + id + keys
    }
}

extension CometStore {
    // True once the line left, so the field keeps one that did not. A second line waits for the first, or a line the
    // field still holds could go twice.
    public func typeInTerminal(_ id: String, line: String) async -> Bool {
        guard terminalsTyping.insert(id).inserted else { return false }
        defer { terminalsTyping.remove(id) }
        return await press(line + TerminalInput.enter, in: id)
    }

    public func interruptTerminal(_ id: String) async { _ = await press(TerminalInput.interrupt, in: id) }

    private func press(_ keys: String, in id: String) async -> Bool {
        guard !isDemoChange, let frame = TerminalInput.frame(id: id, Data(keys.utf8)) else { return false }
        if await sendBytes(frame) { return true }
        report(Self.unreachable)
        return false
    }
}
