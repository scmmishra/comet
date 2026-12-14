import Foundation

public struct ComposerTrigger: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case file
        case command
    }

    public let kind: Kind
    public let start: Int
    public let query: String
}

public struct DraftImage: Sendable, Equatable, Identifiable {
    public let id: UUID
    public let attachment: ImageAttachment

    public init(id: UUID = UUID(), attachment: ImageAttachment) {
        self.id = id
        self.attachment = attachment
    }
}

// The message being written in a thread, with offsets in UTF-16 units as UITextView counts them. A file or a skill
// picked from a list goes in as the same text the Mac app's composer inserts (`triggers::complete`), so the core and
// the agent see no difference.
public struct ComposerDraft: Sendable, Equatable {
    public var text: String
    public var caret: Int
    public private(set) var picked: Set<String>
    public var images: [DraftImage]

    public init(text: String = "", caret: Int? = nil, picked: Set<String> = [], images: [DraftImage] = []) {
        self.text = text
        self.caret = caret ?? text.utf16.count
        self.picked = picked
        self.images = images
    }

    public var isBlank: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    // Text or an image is enough to send, as on the Mac.
    public var hasContent: Bool { !isBlank || !images.isEmpty }

    var imageBytes: Int { images.reduce(0) { $0 + $1.attachment.measuredBytes } }

    public mutating func removeImage(_ id: UUID) {
        images.removeAll { $0.id == id }
    }

    // The list the caret opens. A command lists only at the start of a message, and a picked token opens nothing.
    public var trigger: ComposerTrigger? {
        guard let found = Self.trigger(in: text, caret: caret) else { return nil }
        if found.kind == .command && found.start != 0 { return nil }
        let typed = (text as NSString).substring(with: NSRange(location: found.start, length: caret - found.start))
        return picked.contains(typed) ? nil : found
    }

    public var tokenRanges: [NSRange] {
        Self.tokens(in: text).filter { picked.contains((text as NSString).substring(with: $0)) }
    }

    public mutating func complete(with words: String) {
        guard let trigger else { return }
        let ns = text as NSString
        let next = caret < ns.length ? ns.substring(with: NSRange(location: caret, length: 1)) : ""
        let end = caret + (next.first?.isWhitespace == true ? 1 : 0)
        text = ns.replacingCharacters(in: NSRange(location: trigger.start, length: end - trigger.start), with: "\(words) ")
        caret = trigger.start + words.utf16.count + 1
        picked.insert(words)
    }

    public mutating func removeTrigger() {
        guard let trigger else { return }
        text = (text as NSString).replacingCharacters(in: NSRange(location: trigger.start, length: caret - trigger.start), with: "")
        caret = trigger.start
    }

    // An edit from the field. A backspace into a picked token takes the whole token, as the Mac's composer does.
    public mutating func replace(_ range: NSRange, with replacement: String) {
        var range = range
        if replacement.isEmpty, range.length == 1, let token = tokenRanges.first(where: { NSIntersectionRange($0, range).length > 0 }) {
            range = token
        }
        text = (text as NSString).replacingCharacters(in: range, with: replacement)
        caret = range.location + replacement.utf16.count
    }

    // The + menu starts a mention at the caret, as typing `@` would.
    public mutating func startMention() {
        let before = caret > 0 ? (text as NSString).substring(with: NSRange(location: caret - 1, length: 1)) : ""
        replace(NSRange(location: caret, length: 0), with: before.isEmpty || before.first?.isWhitespace == true ? "@" : " @")
    }

    // A command runs only from the start of a message, so the + menu starts one there.
    public mutating func startCommand() {
        text = isBlank ? "/" : "/ " + text
        caret = 1
    }

    public mutating func clear() {
        self = ComposerDraft()
    }

    // A skill's argument hint shows until anything follows the picked command.
    // The skill just picked at the start, until its arguments begin.
    public func pickedSkill(in skills: [Skill]) -> Skill? {
        let parts = text.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, parts[1].isEmpty, picked.contains(String(parts[0])) else { return nil }
        return skills.first { "/\($0.name)" == parts[0] }
    }

    public static func mention(_ path: String) -> String {
        path.contains(where: \.isWhitespace) ? "@\"\(path)\"" : "@\(path)"
    }

    // `triggers::trigger_at` from the Mac app: a `/` word with no second `/`, or an `@` that starts a word.
    static func trigger(in text: String, caret: Int) -> ComposerTrigger? {
        let ns = text as NSString
        guard caret <= ns.length else { return nil }
        let before = ns.substring(to: caret)
        let word = before.lastIndex(where: \.isWhitespace).map(before.index(after:)) ?? before.startIndex
        let current = before[word...]
        if current.hasPrefix("/"), !current.dropFirst().contains("/") {
            return ComposerTrigger(kind: .command, start: before[..<word].utf16.count, query: String(current.dropFirst()))
        }
        guard let at = before.lastIndex(of: "@") else { return nil }
        let query = before[before.index(after: at)...]
        let startsWord = at == before.startIndex || before[before.index(before: at)].isWhitespace
        guard startsWord, !query.contains(where: { $0.isWhitespace || $0 == "@" }) else { return nil }
        return ComposerTrigger(kind: .file, start: before[..<at].utf16.count, query: String(query))
    }

    // Words that read as a mention (`@path`, `@"a path"`) or as a command at the start of a message.
    public static func tokens(in text: String) -> [NSRange] {
        let ns = text as NSString
        var ranges: [NSRange] = []
        if let match = text.firstMatch(of: #/^\s*(/[^\s/]+)(?:\s|$)/#) {
            ranges.append(NSRange(match.output.1.startIndex..<match.output.1.endIndex, in: text))
        }
        ranges += text.matches(of: #/(?:^|\s)(@(?:"[^"\n]+"|[^\s@]+))/#).map {
            NSRange($0.output.1.startIndex..<$0.output.1.endIndex, in: text)
        }
        return ranges.filter { $0.location + $0.length <= ns.length }
    }
}
