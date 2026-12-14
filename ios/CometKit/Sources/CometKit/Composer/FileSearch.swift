import Foundation

public struct FileResults: Sendable, Equatable {
    public let paths: [String]
    public let pending: Bool
}

// One `files.search` in flight at a time, as the Mac app's `file_search.rs`. While the core answers a new query, the
// list keeps the last answer, narrowed to the paths that still hold the query's letters in order.
struct FileSearch: Sendable {
    private var asked: (project: String, query: String, reqId: String)?
    private var found: (project: String, query: String, paths: [String])?
    private var failed = false
    private var seq = 0

    mutating func ask(project: String, query: String) -> String? {
        if let asked, asked.project == project, asked.query == query { return nil }
        seq += 1
        let reqId = "files-\(seq)"
        asked = (project, query, reqId)
        failed = false
        return reqId
    }

    mutating func take(project: String, query: String, paths: [String], reqId: String?) {
        guard let asked else { return }
        let matches = reqId.map { $0 == asked.reqId } ?? (asked.project == project && asked.query == query)
        if matches {
            failed = false
            found = (project, query, paths)
        }
    }

    mutating func fail(reqId: String) -> Bool {
        guard asked?.reqId == reqId else { return false }
        failed = true
        return true
    }

    func results(project: String, query: String) -> FileResults {
        if let found, found.project == project, found.query == query {
            return FileResults(paths: found.paths, pending: false)
        }
        let waiting = !failed && asked.map { $0.project == project && $0.query == query } == true
        guard waiting, let found, found.project == project else { return FileResults(paths: [], pending: waiting) }
        return FileResults(paths: found.paths.filter { Self.holds($0, query) }, pending: true)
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
