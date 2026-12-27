// What the file finder's sheet holds: the words, and the row the arrow keys moved to.
public struct FileFinder: Sendable, Equatable {
    public var query = "" {
        didSet { if query != oldValue { row = 0 } }
    }
    private var row = 0

    public init() {}

    public func selectedRow(among count: Int) -> Int {
        max(0, min(row, count - 1))
    }

    public mutating func move(by step: Int, among count: Int) {
        guard count > 0 else { return }
        row = ComposerDraft.row(selectedRow(among: count), movedBy: step, among: count)
    }
}
