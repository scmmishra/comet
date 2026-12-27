import Foundation

public struct ComposerTrigger: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case file
        case command
    }

    public let kind: Kind
    public let start: Int
    public let query: String

    // Comet's own commands run only from the start of a message, as on the Mac. A skill may follow any space.
    public var startsMessage: Bool { start == 0 }

    // Nothing is left to choose when the query is already the full name of the one match, so a list would only repeat
    // the text. A name another name starts with still has a choice, and no match still says so.
    public func settles(_ matches: [String]) -> Bool {
        matches == [query]
    }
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
    private struct Selection: Sendable, Equatable {
        let trigger: ComposerTrigger
        let row: Int
    }

    private struct Closed: Sendable, Equatable {
        let kind: ComposerTrigger.Kind
        let start: Int
    }

    struct SentPrompt: Sendable, Equatable {
        let id: String
        let text: String
    }

    public var text: String {
        didSet { forgetClosedList() }
    }
    public var caret: Int {
        didSet { forgetClosedList() }
    }
    public private(set) var picked: Set<String>
    public var images: [DraftImage]
    // The row picked with the arrow keys, for the trigger it was picked in. A new query starts at the top row again.
    private var selection: Selection?
    // The trigger whose list Escape closed. It stays closed until the caret leaves it, as on the Mac.
    private var closed: Closed?
    // The earlier prompt the message holds. Any change to its text ends the walk through them.
    private var recalled: SentPrompt?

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

    // The list the caret opens. A picked token opens nothing, and nor does a list closed with Escape.
    public var trigger: ComposerTrigger? {
        guard let found = Self.trigger(in: text, caret: caret), closed != Closed(kind: found.kind, start: found.start) else { return nil }
        let typed = (text as NSString).substring(with: NSRange(location: found.start, length: caret - found.start))
        return picked.contains(typed) ? nil : found
    }

    public mutating func closeList() {
        guard let trigger else { return }
        closed = Closed(kind: trigger.kind, start: trigger.start)
    }

    // The field sets the text before the caret, so a caret past the end is the moment between the two.
    private mutating func forgetClosedList() {
        guard let closed, caret <= text.utf16.count, Self.trigger(in: text, caret: caret).map({ Closed(kind: $0.kind, start: $0.start) }) != closed else { return }
        self.closed = nil
    }

    public func selectedRow(among count: Int) -> Int {
        guard count > 0, let selection, selection.trigger == trigger else { return 0 }
        return min(selection.row, count - 1)
    }

    // The arrow keys move through the list's rows, and wrap at either end, as on the Mac.
    public mutating func moveSelection(by step: Int, among count: Int) {
        guard count > 0, let trigger else { return }
        selection = Selection(trigger: trigger, row: Self.row(selectedRow(among: count), movedBy: step, among: count))
    }

    static func row(_ row: Int, movedBy step: Int, among count: Int) -> Int {
        ((row + step) % count + count) % count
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

    // The + menu starts a mention or a command at the caret, as typing `@` or `/` would.
    public mutating func startMention() {
        start("@")
    }

    public mutating func startCommand() {
        start("/")
    }

    private mutating func start(_ symbol: String) {
        let before = caret > 0 ? (text as NSString).substring(with: NSRange(location: caret - 1, length: 1)) : ""
        replace(NSRange(location: caret, length: 0), with: before.isEmpty || before.first?.isWhitespace == true ? symbol : " \(symbol)")
    }

    public mutating func clear() {
        self = ComposerDraft()
    }

    public mutating func prepend(text: String, images: [ImageAttachment], skills: Set<String> = []) {
        self.images.insert(contentsOf: images.map { DraftImage(attachment: $0) }, at: 0)
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        pickTokens(in: text, skills: skills)
        if isBlank {
            self.text = text
            self.caret = text.utf16.count
            closeList()
        } else {
            let prefix = "\(text)\n\n"
            self.text = prefix + self.text
            self.caret += prefix.utf16.count
        }
    }

    // Takes back what `prepend` put in. Text the user edited since stays as it is.
    public mutating func removePrepended(text: String, images: [ImageAttachment]) {
        for attachment in images {
            if let index = self.images.firstIndex(where: { $0.attachment == attachment }) { self.images.remove(at: index) }
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if self.text == text || self.text == trimmed {
            self.text = ""
            self.caret = 0
            self.picked = []
        } else if let prefix = ["\(text)\n\n", "\(trimmed)\n\n"].first(where: self.text.hasPrefix) {
            self.text = String(self.text.dropFirst(prefix.count))
            self.caret = max(0, self.caret - prefix.utf16.count)
        }
    }

    public mutating func append(text: String, images: [ImageAttachment], skills: Set<String> = []) {
        self.images.append(contentsOf: images.map { DraftImage(attachment: $0) })
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        pickTokens(in: text, skills: skills)
        self.text = isBlank ? text : "\(self.text)\n\n\(text)"
        self.caret = self.text.utf16.count
        closeList()
    }

    private mutating func pickTokens(in restored: String, skills: Set<String>) {
        let ns = restored as NSString
        picked.formUnion(Self.marks(in: restored, skills: skills).map { ns.substring(with: $0) })
    }

    // Up and Down bring back the prompts sent before, as the Mac's `recall_prompt` does. False leaves the key to the field:
    // the arrow still has a line to move to, or the message holds words or images of the user's own. A prompt sent twice in
    // a row is one step.
    mutating func recall(back: Bool, from sent: [SentPrompt], skills: Set<String>) -> Bool {
        let ns = text as NSString
        guard images.isEmpty, caret <= ns.length, !(back ? ns.substring(to: caret) : ns.substring(from: caret)).contains(where: \.isNewline) else { return false }
        let current = recalled.flatMap { recalled in recalled.text == text ? sent.firstIndex { $0.id == recalled.id } : nil }
        guard current != nil || (back && text.isEmpty) else { return false }
        let at = current ?? sent.count
        let next = back ? sent[..<at].last { $0.text != text } : sent[at...].first { $0.text != text }
        if back && next == nil { return current != nil }
        text = next?.text ?? ""
        caret = text.utf16.count
        pickTokens(in: text, skills: skills)
        closeList()
        recalled = next
        return true
    }

    // The skill just picked at the end of the message, so its argument hint shows until anything follows it.
    public func pickedSkill(in skills: [Skill]) -> Skill? {
        guard text.hasSuffix(" "), let last = text.dropLast().split(whereSeparator: \.isWhitespace).last,
              text.dropLast().hasSuffix(last), picked.contains(String(last)) else { return nil }
        return skills.first { "/\($0.name)" == last }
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

    // Words that read as a mention (`@path`, `@"a path"`) or as a command (`/name`), wherever they start a word.
    static func tokens(in text: String) -> [NSRange] {
        let commands = text.matches(of: #/(?:^|\s)(/[^\s/]+)(?=\s|$)/#).map { $0.output.1 }
        let mentions = text.matches(of: #/(?:^|\s)(@(?:"[^"\n]+"|[^\s@]+))/#).map { $0.output.1 }
        return (commands + mentions).map { NSRange($0.startIndex..<$0.endIndex, in: text) }.sorted { $0.location < $1.location }
    }

    // A sent message marks its mentions, a command at its start, and a known skill anywhere. A word such as `/tmp` later
    // in the text is a path, not a command.
    public static func marks(in text: String, skills: Set<String>) -> [NSRange] {
        let ns = text as NSString
        return tokens(in: text).filter { range in
            let word = ns.substring(with: range)
            return !word.hasPrefix("/") || skills.contains(String(word.dropFirst()))
                || ns.substring(to: range.location).allSatisfy(\.isWhitespace)
        }
    }
}
