import Foundation

public struct MarkdownListItem: Sendable, Equatable {
    public let depth: Int
    public let ordinal: Int?
    public let text: AttributedString
}

public enum MarkdownBlock: Sendable, Equatable {
    case paragraph(AttributedString)
    case heading(level: Int, AttributedString)
    case list([MarkdownListItem])
    case code(language: String?, text: String)
    case table(header: [AttributedString], rows: [[AttributedString]])
    case image(alt: String, source: String)
    case quote(AttributedString)
    case rule
}

// Splits an agent's reply into the blocks the thread draws. Inline styles (strong, emphasis, code, links) stay on the text.
public enum MarkdownBlocks {
    public static func parse(_ markdown: String) -> [MarkdownBlock] {
        let options = AttributedString.MarkdownParsingOptions(allowsExtendedAttributes: false, interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
        guard let document = try? AttributedString(markdown: markdown, options: options) else {
            return [.paragraph(AttributedString(markdown))]
        }
        var groups: [(PresentationIntent.IntentType?, [(PresentationIntent?, Range<AttributedString.Index>)])] = []
        for (intent, range) in document.runs[\.presentationIntent] {
            let outer = intent?.components.last
            if let last = groups.last, last.0?.identity == outer?.identity, outer != nil {
                groups[groups.count - 1].1.append((intent, range))
            } else {
                groups.append((outer, [(intent, range)]))
            }
        }
        return groups.flatMap { outer, runs in blocks(outer?.kind, runs: runs, in: document) }
    }

    private static func blocks(_ kind: PresentationIntent.Kind?, runs: [(PresentationIntent?, Range<AttributedString.Index>)], in document: AttributedString) -> [MarkdownBlock] {
        switch kind {
        case .codeBlock(let language):
            let text = runs.map { String(document[$0.1].characters) }.joined()
            return [.code(language: language.flatMap { $0.isEmpty ? nil : $0 }, text: text.hasSuffix("\n") ? String(text.dropLast()) : text)]
        case .header(let level):
            return [.heading(level: level, inline(runs, in: document))]
        case .orderedList, .unorderedList:
            return [.list(listItems(runs, in: document))]
        case .table:
            return [table(runs, in: document)]
        case .blockQuote:
            return [.quote(inline(runs, in: document))]
        case .thematicBreak:
            return [.rule]
        default:
            return paragraphBlocks(inline(runs, in: document))
        }
    }

    private static func paragraphBlocks(_ text: AttributedString) -> [MarkdownBlock] {
        guard text.runs.contains(where: { $0.imageURL != nil && $0.link == nil }) else {
            return text.characters.isEmpty ? [] : [.paragraph(text)]
        }
        var out: [MarkdownBlock] = []
        var buffer = AttributedString()
        var pendingImage: (url: URL, alt: String)?
        func flushParagraph() {
            let trimmed = String(buffer.characters).trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { out.append(.paragraph(buffer)) }
            buffer = AttributedString()
        }
        func flushImage() {
            guard let image = pendingImage else { return }
            out.append(.image(alt: image.alt, source: image.url.absoluteString))
            pendingImage = nil
        }
        for run in text.runs {
            // Linked images stay inline so badge rows keep both their layout and their link target.
            if let url = run.imageURL, run.link == nil {
                flushParagraph()
                let fragment = String(text[run.range].characters)
                if pendingImage?.url == url {
                    pendingImage?.alt += fragment
                } else {
                    flushImage()
                    pendingImage = (url, fragment)
                }
            } else {
                flushImage()
                buffer += AttributedString(text[run.range])
            }
        }
        flushImage()
        flushParagraph()
        return out
    }

    private static func inline(_ runs: [(PresentationIntent?, Range<AttributedString.Index>)], in document: AttributedString) -> AttributedString {
        var text = AttributedString()
        var paragraph: Int?
        for (intent, range) in runs {
            let identity = intent?.components.first?.identity
            if let paragraph, paragraph != identity { text += AttributedString("\n") }
            paragraph = identity
            var piece = AttributedString(document[range])
            piece.presentationIntent = nil
            text += piece
        }
        return text
    }

    private static func listItems(_ runs: [(PresentationIntent?, Range<AttributedString.Index>)], in document: AttributedString) -> [MarkdownListItem] {
        var items: [(identity: Int, depth: Int, ordinal: Int?, runs: [(PresentationIntent?, Range<AttributedString.Index>)])] = []
        for run in runs {
            guard let components = run.0?.components,
                  let itemIndex = components.firstIndex(where: { if case .listItem = $0.kind { true } else { false } })
            else { continue }
            let item = components[itemIndex]
            let lists = components[itemIndex...].filter {
                switch $0.kind {
                case .orderedList, .unorderedList: true
                default: false
                }
            }
            let ordered = lists.first.map { if case .orderedList = $0.kind { true } else { false } } ?? false
            var ordinal: Int?
            if ordered, case .listItem(let number) = item.kind { ordinal = number }
            if let last = items.last, last.identity == item.identity {
                items[items.count - 1].runs.append(run)
            } else {
                items.append((item.identity, max(lists.count - 1, 0), ordinal, [run]))
            }
        }
        return items.map { MarkdownListItem(depth: $0.depth, ordinal: $0.ordinal, text: inline($0.runs, in: document)) }
    }

    private static func table(_ runs: [(PresentationIntent?, Range<AttributedString.Index>)], in document: AttributedString) -> MarkdownBlock {
        var header: [AttributedString] = []
        var rows: [Int: [Int: AttributedString]] = [:]
        for (intent, range) in runs {
            guard let components = intent?.components else { continue }
            var column = 0, row: Int?
            for component in components {
                switch component.kind {
                case .tableCell(let index): column = index
                case .tableRow(let index): row = index
                default: break
                }
            }
            var piece = AttributedString(document[range])
            piece.presentationIntent = nil
            if let row {
                rows[row, default: [:]][column, default: AttributedString()] += piece
            } else {
                while header.count <= column { header.append(AttributedString()) }
                header[column] += piece
            }
        }
        let width = max(header.count, rows.values.map { ($0.keys.max() ?? -1) + 1 }.max() ?? 0)
        let body = rows.keys.sorted().map { index in (0..<width).map { rows[index]?[$0] ?? AttributedString() } }
        return .table(header: header + Array(repeating: AttributedString(), count: width - header.count), rows: body)
    }
}

// A reply's blocks, kept by its item, so a row the thread draws again does not parse its reply again. A reply that
// streams still parses once per delta, and keeps one entry.
@MainActor
public final class ParsedMarkdown {
    private static let kept = 64

    private var parsed: [String: (text: String, blocks: [MarkdownBlock])] = [:]
    private var order: [String] = []

    nonisolated public init() {}

    public func blocks(id: String, text: String) -> [MarkdownBlock] {
        if let kept = parsed[id], kept.text == text { return kept.blocks }
        let blocks = MarkdownBlocks.parse(text)
        if parsed.updateValue((text, blocks), forKey: id) == nil { order.append(id) }
        if order.count > Self.kept { parsed[order.removeFirst()] = nil }
        return blocks
    }
}
