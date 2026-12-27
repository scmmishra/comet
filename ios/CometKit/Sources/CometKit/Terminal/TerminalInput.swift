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
    // False when the line did not go, so the field keeps it.
    public func typeInTerminal(_ id: String, line: String) -> Bool { press(line + TerminalInput.enter, in: id) }

    public func interruptTerminal(_ id: String) { _ = press(TerminalInput.interrupt, in: id) }

    private func press(_ keys: String, in id: String) -> Bool {
        guard !isDemoChange, let frame = TerminalInput.frame(id: id, Data(keys.utf8)) else { return false }
        if sendBytes(frame) { return true }
        report(Self.unreachable)
        return false
    }
}
