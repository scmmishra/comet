import Foundation

// Which files of a review are folded. Each file starts folded or open, and `toggled` holds the files the user changed.
public struct ReviewFolds: Sendable, Equatable {
    private var toggled: Set<String> = []

    public init() {}

    public func isFolded(_ file: ReviewFile, among count: Int) -> Bool {
        file.startsFolded(among: count) != toggled.contains(file.id)
    }

    public mutating func toggle(_ file: ReviewFile) {
        if !toggled.insert(file.id).inserted { toggled.remove(file.id) }
    }

    // A pick in the wide layout's list only ever opens a file. It says whether the file was folded.
    public mutating func open(_ file: ReviewFile, among count: Int) -> Bool {
        guard isFolded(file, among: count) else { return false }
        toggle(file)
        return true
    }
}
