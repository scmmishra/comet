import Foundation

// Finds words in what a thread draws. It walks the core's rows, not the lines on screen, since a closed fold leaves
// its items out of those. A match names what has to open before it shows.
public struct ThreadFind: Sendable {
    // Where in its item a text sits: the block, then the list item or the cell. The views count the same way.
    public typealias Place = [Int]

    public struct Match: Sendable, Equatable {
        public let item: String
        public let place: Place
        // Counts the matches in that one text.
        public let nth: Int
        // The keys in `TabSessionState.open` of what hides it, from the outside in.
        let opens: [String]

        func isAt(_ other: Match) -> Bool {
            item == other.item && place == other.place && nth == other.nth
        }
    }

    private struct Searched: Sendable {
        let item: ThreadItem
        var texts: [(place: Place, text: String)]
        // Working out an edit's lines takes long, and most edits hold no match. So they wait for a query one holds.
        var edits: [TextEditItem]
        var query: String?
        var counts: [Int] = []
    }

    // A thread that streams searches again on every delta, and most of its items stay the same. Comparing them is
    // cheap, since they hold the same strings.
    private var searched: [String: Searched] = [:]

    mutating func matches(of query: String, in session: TabSessionState) -> [Match] {
        let items = Dictionary(session.items.lazy.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var out: [Match] = []
        func see(_ id: String, _ opens: [String]) {
            guard let item = items[id] else { return }
            var entry = searched[id].flatMap { $0.item == item ? $0 : nil } ?? Searched(item: item, texts: item.shownTexts, edits: item.shownEdits)
            if entry.query != query {
                if entry.edits.contains(where: { Self.finds(query, in: $0.before) || Self.finds(query, in: $0.after) }) {
                    entry.texts += LineDiff(edits: entry.edits).lines.enumerated().map { ([$0], $1.text) }
                    entry.edits = []
                }
                entry.query = query
                entry.counts = entry.texts.map { Self.ranges(of: query, in: $0.text).count }
                searched[id] = entry
            }
            for (text, count) in zip(entry.texts, entry.counts) where count > 0 {
                let opens = opens + item.opens(at: text.place)
                out += (0..<count).map { Match(item: id, place: text.place, nth: $0, opens: opens) }
            }
        }
        func walk(_ rows: [ThreadRow], _ opens: [String]) {
            for row in rows {
                switch row {
                case .item(let id): see(id, opens)
                case .group(let id, let steps, _, _, _): steps.forEach { see($0, opens + [id]) }
                case .fold(let id, let inner, _, _): walk(inner, opens + [id])
                case .working, .unknown: break
                }
            }
        }
        walk(session.rows ?? session.items.map { .item(id: $0.id) }, [])
        return out
    }

    private static func finds(_ query: String, in text: String) -> Bool {
        text.range(of: query, options: options) != nil
    }

    private static let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]

    // The view that draws a text marks it with this too, so what counts is what shows.
    public static func ranges(of query: String, in text: String) -> [Range<String.Index>] {
        guard !query.allSatisfy(\.isWhitespace) else { return [] }
        var out: [Range<String.Index>] = []
        var rest = text.startIndex..<text.endIndex
        // A query of accents alone folds to nothing, and matches nothing in no space at all.
        while let match = text.range(of: query, options: options, range: rest), !match.isEmpty {
            out.append(match)
            rest = match.upperBound..<text.endIndex
        }
        return out
    }
}

private extension ThreadItem {
    var shownTexts: [(place: ThreadFind.Place, text: String)] {
        switch self {
        case .user(_, let text, _, _, _, _, _), .taskReport(_, let text), .notice(_, let text, _, _), .error(_, let text): [([], text)]
        case .selfStarted(_, let text, _): [([], text.oneLine)]
        case .text(_, let text, _, _, _): MarkdownBlocks.reply(text).shownTexts
        case .thinking(_, let text, _, let label): [([], label)] + (text.map { [([0], $0)] } ?? [])
        case .tool where !shownEdits.isEmpty: [([], stepLabel)]
        case .tool(_, _, let summary, _, _, let result, let kind, _, _):
            [([], stepLabel)] + (kind == "command" ? [([0], StepDetail.command(summary))] : []) + (result.map { [([1], StepDetail.output($0.output))] } ?? [])
        case .changes(_, let files): files.enumerated().map { ([$0], $1.path) }
        case .visual(_, let title, let parts):
            (title.map { [([], $0)] } ?? []) + parts.enumerated().flatMap { index, part in part.shownTexts.map { ([index] + $0.place, $0.text) } }
        case .permission, .question, .compaction, .result, .handoff, .unknown: []
        }
    }

    // What has to open in the item itself. A step shows its label closed too, and that one has no place.
    func opens(at place: ThreadFind.Place) -> [String] {
        guard let index = place.first else { return [] }
        return switch self {
        case .thinking(let id, _, _, _): [id]
        case .tool(let id, _, _, _, _, _, _, _, _): index < StepDetail.editLines ? [id] : [id, StepDetail.more(id)]
        case .changes(let id, _): index < StepDetail.files ? [] : [id]
        default: []
        }
    }
}

private extension VisualPart {
    var shownTexts: [(place: ThreadFind.Place, text: String)] {
        if case .markdown(let text) = self { MarkdownBlocks.reply(text).shownTexts } else { [] }
    }
}

private extension [MarkdownBlock] {
    var shownTexts: [(place: ThreadFind.Place, text: String)] {
        enumerated().flatMap { index, block in block.shownTexts.map { ([index] + $0.place, String($0.text.characters)) } }
    }
}

private extension MarkdownBlock {
    var shownTexts: [(place: ThreadFind.Place, text: AttributedString)] {
        switch self {
        case .paragraph(let text), .heading(_, let text), .quote(let text): [([], text)]
        case .list(let items): items.enumerated().map { ([$0], $1.text) }
        case .code(_, let text): isDiagram ? [] : [([], AttributedString(text))]
        case .table(let header, let rows): ([header] + rows).enumerated().flatMap { row, cells in cells.enumerated().map { ([row, $0], $1) } }
        case .image, .rule: []
        }
    }
}
