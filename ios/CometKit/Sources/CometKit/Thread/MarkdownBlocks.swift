import Foundation

public struct MarkdownImageRef: Sendable, Equatable {
    public let alt: String
    public let source: String

    public init(alt: String, source: String) {
        self.alt = alt
        self.source = source
    }
}

public struct MarkdownListItem: Sendable, Equatable {
    public let depth: Int
    public let ordinal: Int?
    public let text: AttributedString
    public let images: [MarkdownImageRef]

    public init(depth: Int, ordinal: Int?, text: AttributedString, images: [MarkdownImageRef] = []) {
        self.depth = depth
        self.ordinal = ordinal
        self.text = text
        self.images = images
    }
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

    // A Mermaid block shows as a picture, not as its source.
    public var isDiagram: Bool {
        if case .code(let language, _) = self { language?.lowercased() == "mermaid" } else { false }
    }
}

// Splits an agent's reply into the blocks the thread draws. Inline styles (strong, emphasis, code, links) stay on the text.
public enum MarkdownBlocks {
    // Foundation drops an image with no alt text, since no character is left to carry its URL. This one stands in for the alt.
    private static let emptyAltSentinel = "\u{FFFC}"

    private enum Piece {
        case text(AttributedString)
        case image(MarkdownImageRef)
    }

    // An agent's reply names the files of its project. The thread draws these blocks, and its find searches them.
    public static func reply(_ markdown: String) -> [MarkdownBlock] { parse(markdown).map(linkingFiles) }

    public static func parse(_ markdown: String) -> [MarkdownBlock] {
        let options = AttributedString.MarkdownParsingOptions(allowsExtendedAttributes: false, interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
        guard let document = try? AttributedString(markdown: markingEmptyAlts(in: markdown), options: options) else {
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
            let text = withoutSentinel(runs.map { String(document[$0.1].characters) }.joined())
            let language = language.map(withoutSentinel)
            return [.code(language: language.flatMap { $0.isEmpty ? nil : $0 }, text: text.hasSuffix("\n") ? String(text.dropLast()) : text)]
        case .header(let level):
            return split(inline(runs, in: document), trimming: true) { .heading(level: level, $0) }
        case .orderedList, .unorderedList:
            return [.list(listItems(runs, in: document))]
        case .table:
            return table(runs, in: document)
        case .blockQuote:
            return split(inline(runs, in: document), trimming: true) { .quote($0) }
        case .thematicBreak:
            return [.rule]
        default:
            return split(inline(runs, in: document), trimming: false) { .paragraph($0) }
        }
    }

    private static func split(_ text: AttributedString, trimming: Bool, wrap: (AttributedString) -> MarkdownBlock) -> [MarkdownBlock] {
        let pieces = pieces(of: text)
        return pieces.compactMap { piece in
            switch piece {
            case .image(let image):
                return .image(alt: image.alt, source: image.source)
            case .text(let text):
                guard pieces.count > 1 else { return wrap(text) }
                let core = trimmed(text)
                guard !core.characters.isEmpty else { return nil }
                return wrap(trimming ? core : text)
            }
        }
    }

    private static func pieces(of text: AttributedString) -> [Piece] {
        var out: [Piece] = []
        var buffer = AttributedString()
        var pendingImage: (url: URL, alt: String)?
        func flushText() {
            let text = cleanInline(buffer)
            if !text.characters.isEmpty { out.append(.text(text)) }
            buffer = AttributedString()
        }
        func flushImage() {
            guard let image = pendingImage else { return }
            out.append(.image(MarkdownImageRef(alt: withoutSentinel(image.alt), source: image.url.absoluteString)))
            pendingImage = nil
        }
        for run in text.runs {
            // Linked images stay inline so badge rows keep both their layout and their link target.
            if let url = run.imageURL, run.link == nil {
                flushText()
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
        flushText()
        return out
    }

    private static func images(in pieces: [Piece]) -> [MarkdownImageRef] {
        pieces.compactMap { if case .image(let image) = $0 { image } else { nil } }
    }

    // Joins the text around removed images, with one line break or space where the images left several.
    private static func joinedText(of pieces: [Piece]) -> AttributedString {
        var joined = AttributedString()
        var gap = ""
        for case .text(let text) in pieces {
            let characters = String(text.characters)
            gap += characters.prefix(while: \.isWhitespace)
            let core = trimmed(text)
            guard !core.characters.isEmpty else { continue }
            if !joined.characters.isEmpty, !gap.isEmpty {
                joined += AttributedString(gap.contains(where: \.isNewline) ? "\n" : " ")
            }
            joined += core
            gap = String(characters.reversed().prefix(while: \.isWhitespace))
        }
        return joined
    }

    private static func trimmed(_ text: AttributedString) -> AttributedString {
        let characters = text.characters
        guard let first = characters.firstIndex(where: { !$0.isWhitespace }),
              let last = characters.lastIndex(where: { !$0.isWhitespace })
        else { return AttributedString() }
        return AttributedString(text[first...last])
    }

    private static func withoutSentinel(_ text: String) -> String {
        text.replacingOccurrences(of: emptyAltSentinel, with: "")
    }

    // A linked image with no alt text has nothing to tap once its sentinel goes, so it shows its link's address.
    // Foundation keeps no `imageURL` on an image inside a link, so only the sentinel tells that one was there.
    private static func cleanInline(_ text: AttributedString) -> AttributedString {
        var out = AttributedString()
        for (link, range) in text.runs[\.link] {
            let group = text[range]
            var stripped = AttributedString(group)
            while let sentinel = stripped.range(of: emptyAltSentinel) { stripped.removeSubrange(sentinel) }
            let hadEmptyAltImage = String(group.characters).contains(emptyAltSentinel)
            if let link, hadEmptyAltImage, stripped.characters.allSatisfy(\.isWhitespace), let first = group.runs.first {
                out += AttributedString(link.absoluteString, attributes: first.attributes)
            } else {
                out += stripped
            }
        }
        return out
    }

    private static func linkingFiles(in block: MarkdownBlock) -> MarkdownBlock {
        switch block {
        case .paragraph(let text): .paragraph(linkingFiles(in: text))
        case .heading(let level, let text): .heading(level: level, linkingFiles(in: text))
        case .quote(let text): .quote(linkingFiles(in: text))
        case .list(let items): .list(items.map { MarkdownListItem(depth: $0.depth, ordinal: $0.ordinal, text: linkingFiles(in: $0.text), images: $0.images) })
        case .table(let header, let rows): .table(header: header.map(linkingFiles), rows: rows.map { $0.map(linkingFiles) })
        case .code, .image, .rule: block
        }
    }

    // Inline code that names a file shows the file's name and opens it, as in the Mac app.
    private static func linkingFiles(in text: AttributedString) -> AttributedString {
        var out = AttributedString()
        for run in text.runs {
            var piece = AttributedString(text[run.range])
            if run.link == nil, run.inlinePresentationIntent?.contains(.code) == true, let file = FileReference(code: String(piece.characters)) {
                piece = AttributedString(file.label, attributes: run.attributes)
                piece.link = file.url
            }
            out += piece
        }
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
        return items.map { item in
            let text = inline(item.runs, in: document)
            let pieces = pieces(of: text)
            let images = images(in: pieces)
            return MarkdownListItem(
                depth: item.depth,
                ordinal: item.ordinal,
                text: images.isEmpty ? cleanInline(text) : joinedText(of: pieces),
                images: images
            )
        }
    }

    private static func table(_ runs: [(PresentationIntent?, Range<AttributedString.Index>)], in document: AttributedString) -> [MarkdownBlock] {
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
        header += Array(repeating: AttributedString(), count: width - header.count)
        let images = (header + body.joined()).flatMap { images(in: pieces(of: $0)) }
        return [.table(header: header.map(cleanInline), rows: body.map { $0.map(cleanInline) })]
            + images.map { .image(alt: $0.alt, source: $0.source) }
    }
}

extension MarkdownBlocks {
    private static let emptyImage = "![]("

    // Marks code too, since only the parser knows what is code. Every output path takes the sentinel out again.
    private static func markingEmptyAlts(in markdown: String) -> String {
        guard markdown.contains(emptyImage) else { return markdown }
        let bytes = Array(markdown.utf8)
        var out: [UInt8] = []
        var backslashes = 0
        var index = 0
        while index < bytes.count {
            let byte = bytes[index]
            if byte == UInt8(ascii: "!"), backslashes.isMultiple(of: 2), bytes[index...].starts(with: emptyImage.utf8) {
                out += "![\(emptyAltSentinel)](".utf8
                index += emptyImage.utf8.count
                backslashes = 0
                continue
            }
            backslashes = byte == UInt8(ascii: "\\") ? backslashes + 1 : 0
            out.append(byte)
            index += 1
        }
        return String(decoding: out, as: UTF8.self)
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
        let blocks = MarkdownBlocks.reply(text)
        if parsed.updateValue((text, blocks), forKey: id) == nil { order.append(id) }
        if order.count > Self.kept { parsed[order.removeFirst()] = nil }
        return blocks
    }
}
