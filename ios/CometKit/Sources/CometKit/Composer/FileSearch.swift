import Foundation

public struct FileResults: Sendable, Equatable {
    public enum State: Sendable, Equatable {
        case searching
        case done
        case failed
    }

    public let paths: [String]
    public let state: State
}

// The lists that search files. Each keeps its own search, so the file finder does not disturb an `@` in the message box.
public enum FileSearchPlace: String, Sendable, CaseIterable {
    case message = "files"
    case finder
}

// One `files.search` in flight at a time, as the Mac app's `file_search.rs`. While the core answers a new query, the
// list keeps the last answer, narrowed to the paths that still hold the query's letters in order.
struct FileSearch: Sendable {
    typealias Request = (project: String, query: String, reqId: String)

    private var asked: Request?
    private var state = FileResults.State.done
    private var found: (project: String, query: String, paths: [String])?
    private var seq = 0
    private let place: FileSearchPlace

    init(_ place: FileSearchPlace) {
        self.place = place
    }

    mutating func ask(project: String, query: String) -> Request? {
        if let asked, state != .failed, asked.project == project, asked.query == query { return nil }
        seq += 1
        let request = (project, query, "\(place.rawValue)-\(seq)")
        asked = request
        state = .searching
        return request
    }

    // The request the core has not answered, asked anew.
    mutating func askAgain() -> Request? {
        guard let asked, state == .searching else { return nil }
        self.asked = nil
        return ask(project: asked.project, query: asked.query)
    }

    mutating func take(project: String, query: String, paths: [String], reqId: String?) {
        guard let asked else { return }
        let matches = reqId.map { $0 == asked.reqId } ?? (asked.project == project && asked.query == query)
        if matches {
            state = .done
            found = (project, query, paths)
        }
    }

    mutating func fail(reqId: String) -> Bool {
        guard asked?.reqId == reqId else { return false }
        state = .failed
        return true
    }

    func results(project: String, query: String) -> FileResults {
        if let found, found.project == project, found.query == query {
            return FileResults(paths: found.paths, state: .done)
        }
        if state == .failed, let asked, asked.project == project, asked.query == query { return FileResults(paths: [], state: .failed) }
        let last = found.flatMap { $0.project == project ? $0.paths : nil } ?? []
        return FileResults(paths: last.filter { Self.holds($0, query) }, state: .searching)
    }

    static func holds(_ path: String, _ query: String) -> Bool {
        var letters = path.lowercased().makeIterator()
        return query.trimmingCharacters(in: .whitespaces).lowercased().allSatisfy { wanted in
            while let letter = letters.next() {
                if letter == wanted { return true }
            }
            return false
        }
    }
}
