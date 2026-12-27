import Foundation

// A file an agent names in a reply, with the line it points at. A port of the Mac app's `file_reference`, `file_label`
// and `linked_file` in `native/src/reply.rs`.
public struct FileReference: Hashable, Sendable {
    private static let scheme = "comet-file:"
    private static let numberedSchemes: Set<Substring> = ["tel", "sms", "localhost"]
    private static let topDomains: Set<Substring> = ["com", "org", "net", "io", "dev", "app", "ai", "co", "sh", "me", "gg", "so", "edu"]
    // Nothing a URL gives a meaning of its own, and no colon, since one before digits names a line.
    private static let plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._-~+@")

    public let path: String
    public let line: Int?

    public init(path: String, line: Int?) {
        self.path = path
        self.line = line
    }

    // Inline code that names a file of a project, by a path, or by a name and a line.
    public init?(code: String) {
        let candidate = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !candidate.isEmpty, !candidate.contains(where: { $0.isWhitespace || "`<>\"'".contains($0) }), candidate.prefixMatch(of: /[A-Za-z][A-Za-z0-9+.\-]*:\/\//) == nil else { return nil }
        let (path, line) = Self.splitPosition(candidate[...])
        guard !path.isEmpty, !path.hasSuffix("/"), !Self.elided(path), line != nil || path.contains("/") else { return nil }
        let explicit = ["~/", "./", "../", "/"].contains(where: path.hasPrefix)
        let name = Self.name(of: path)
        if !explicit && (Self.isHostname(Self.firstSegment(of: path)) || Self.hasVersionSuffix(name)) { return nil }
        guard line != nil || Self.hasExtension(name) else { return nil }
        self.init(path: String(path), line: line)
    }

    // The target of a link, when it is a file and not a web page or another app.
    public init?(target: String) {
        if target.hasPrefix(Self.scheme) {
            let (path, line) = Self.splitPosition(target.dropFirst(Self.scheme.count))
            self.init(path: Self.decoded(path), line: line)
            return
        }
        var path = target[...]
        let local = path.hasPrefix("file://")
        if local {
            path = path.dropFirst("file://".count)
            if path.hasPrefix("localhost") { path = path.dropFirst("localhost".count) }
        }
        var fragment: Substring = ""
        if let hash = path.lastIndex(of: "#"), !path[hash...].contains("/") {
            fragment = path[path.index(after: hash)...]
            path = path[..<hash]
        }
        var (file, line) = Self.splitPosition(Self.withoutRangeEnd(path))
        line = line ?? Self.line(ofFragment: fragment)
        guard !file.isEmpty, !file.hasPrefix("//"), local ? file.hasPrefix("/") : Self.isPath(file, line: line) else { return nil }
        self.init(path: Self.decoded(file), line: line)
    }

    public var name: String { String(Self.name(of: path[...])) }

    public var label: String { line.map { "\(name) · L\($0)" } ?? name }

    public var url: URL {
        let encoded = path.addingPercentEncoding(withAllowedCharacters: Self.plain) ?? path
        return URL(string: Self.scheme + encoded + (line.map { ":\($0)" } ?? ""))!
    }

    private static func splitPosition(_ candidate: Substring) -> (Substring, Int?) {
        func number(_ text: Substring) -> Int? { !text.isEmpty && text.utf8.allSatisfy(isDigit) ? Int(text) : nil }
        guard let last = candidate.lastIndex(of: ":"), let end = number(candidate[candidate.index(after: last)...]) else { return (candidate, nil) }
        let rest = candidate[..<last]
        if let colon = rest.lastIndex(of: ":"), let line = number(rest[rest.index(after: colon)...]) { return (rest[..<colon], line) }
        return (rest, end)
    }

    private static func isDigit(_ byte: UInt8) -> Bool { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) }

    private static func isWord(_ text: Substring, or extra: String) -> Bool {
        !text.isEmpty && text.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) || extra.contains($0) }
    }

    private static func name(of path: Substring) -> Substring { path.split(separator: "/").last ?? path }

    private static func firstSegment(of path: Substring) -> Substring { path.prefix { $0 != "/" } }

    private static func elided(_ path: Substring) -> Bool {
        path.split(separator: "/").contains { $0 == "…" || ($0.utf8.count >= 3 && $0.allSatisfy { $0 == "." }) }
    }

    private static func hasExtension(_ name: Substring) -> Bool {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return false }
        return isWord(name[name.index(after: dot)...], or: "_-")
    }

    private static func hasVersionSuffix(_ name: Substring) -> Bool {
        guard let dot = name.lastIndex(of: "."), let before = name[..<dot].utf8.last, let after = name[name.index(after: dot)...].utf8.first else { return false }
        return isDigit(before) && isDigit(after)
    }

    private static func isHostname(_ segment: Substring) -> Bool {
        let parts = Substring(segment.lowercased()).split(separator: ".", omittingEmptySubsequences: false)
        return parts.count > 1 && topDomains.contains(parts[parts.count - 1]) && parts.dropLast().allSatisfy { isWord($0, or: "-") }
    }

    private static func isPath(_ target: Substring, line: Int?) -> Bool {
        let first = firstSegment(of: target)
        if first.contains(":") || target.hasPrefix("?") { return false }
        if target.contains("/") { return !isHostname(first) && !target.hasSuffix("/") }
        let host = isHostname(target) && !target.hasSuffix(".sh")
        return !host && !target.contains("@") && !(line != nil && numberedSchemes.contains(target))
    }

    private static func withoutRangeEnd(_ target: Substring) -> Substring {
        guard let dash = target.lastIndex(of: "-") else { return target }
        let end = target[target.index(after: dash)...], start = target[..<dash]
        return !end.isEmpty && end.utf8.allSatisfy(isDigit) && splitPosition(start).1 != nil ? start : target
    }

    private static func line(ofFragment fragment: Substring) -> Int? {
        fragment.hasPrefix("L") ? Int(String(fragment.dropFirst().prefix { $0.isASCII && $0.isNumber })) : nil
    }

    private static func decoded(_ target: Substring) -> String { target.removingPercentEncoding ?? String(target) }
}

// What the app can open over a thread.
public enum OpenTarget: Hashable, Sendable {
    case file(FileReference)
    case review(ReviewScope)

    // A relative path that a subagent in a worktree of its own names is in that worktree.
    public func inside(_ folder: String?) -> OpenTarget {
        guard case .file(let file) = self, let folder, !file.path.hasPrefix("/"), !file.path.hasPrefix("~") else { return self }
        return .file(FileReference(path: "\(folder)/\(file.path)", line: file.line))
    }
}
