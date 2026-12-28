import Foundation

// What the core reads of a file for a viewer, at most its first megabyte.
public enum FileContent: Sendable, Equatable {
    case text(String, truncated: Bool)
    case image(ImageAttachment)
    case imageTooLarge
    case binary
    case missing
}

// The lines of a file, with their colours, ready to draw. Made off the main actor, since a file can hold a megabyte.
public struct SourceText: Sendable {
    // A minified file can hold one line of a megabyte, which a text view cannot lay out.
    static let maxLineLength = 2_000

    public let lines: [String]
    // In cells.
    public let longest: Int
    public let spans: [[SyntaxSpan]]?

    public init(_ text: String, path: String) {
        // Swift reads "\r\n" as one character, so a line break is either.
        var split = text.split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" }
        if split.last?.isEmpty == true { split.removeLast() }
        lines = split.map { CodeCells.expandingTabs(in: $0.utf8.count > Self.maxLineLength && $0.count > Self.maxLineLength ? $0.prefix(Self.maxLineLength) + "…" : String($0)) }
        longest = lines.map(CodeCells.count).max() ?? 0
        spans = Highlighter(path: path)?.spans(of: lines)
    }
}

// The core's `FileView`. An image that did not change since `stamp` comes with no content.
public struct FileView: Decodable, Sendable, Equatable {
    public let content: FileContent?
    public let stamp: String?

    private enum CodingKeys: String, CodingKey {
        case text, binary, image, missing, truncated, mediaType, data, stamp, unchanged
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func flag(_ key: CodingKeys) throws -> Bool { try c.decodeIfPresent(Bool.self, forKey: key) ?? false }
        stamp = try c.decodeIfPresent(String.self, forKey: .stamp)
        content = if try flag(.missing) {
            .missing
        } else if try flag(.unchanged) {
            nil
        } else if try flag(.image) {
            if let data = try c.decodeIfPresent(String.self, forKey: .data) {
                .image(ImageAttachment(mediaType: try c.decodeIfPresent(String.self, forKey: .mediaType) ?? "", data: data))
            } else {
                .imageTooLarge
            }
        } else if let text = try c.decodeIfPresent(String.self, forKey: .text) {
            .text(text, truncated: try flag(.truncated))
        } else {
            .binary
        }
    }
}

// A file on its way to the file screen. The core first finds the file the name means, then reads it.
public struct FileRead: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case loading
        // The core answers a read with the stamp of the content the phone holds with no content, if it did not change.
        case loaded(FileContent, stamp: String?)
        case failed(String)
    }

    let project: String
    let path: String
    // The file's own path, once found.
    public internal(set) var file: String?
    public internal(set) var phase = Phase.loading
    var stamp: String? { if case .loaded(_, let stamp) = phase { stamp } else { nil } }
    // The request not yet answered.
    var reqId: String?
}
