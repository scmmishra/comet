import Foundation

public struct DiffHunk: Sendable, Equatable {
    public let oldStart: Int
    public let newStart: Int
    public let lines: [DiffLine]
}

public struct PatchFile: Sendable, Equatable {
    public enum Status: Sendable, Equatable {
        case added
        case modified
        case deleted
        case renamed
        case copied
    }

    public var oldPath: String?
    public var newPath: String?
    public var status: Status = .modified
    public var binary = false
    public var hunks: [DiffHunk] = []
}

// A port of the Mac app's `diff_view::model::parse`: one patch can hold several files, and the core may cut a large
// patch in the middle of a hunk.
public enum UnifiedDiff {
    public static func parse(_ patch: String) -> [PatchFile] {
        // Swift reads "\r\n" as one character, so a line break is either.
        let lines = patch.split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" }
        var files: [PatchFile] = []
        var current: PatchFile?
        var inHeader = false
        var i = 0
        while i < lines.count {
            let line = lines[i]
            if line.hasPrefix("diff --git ") {
                if let current { files.append(current) }
                let (a, b) = gitPaths(line.dropFirst("diff --git ".count))
                current = PatchFile(oldPath: a, newPath: b)
                inHeader = true
                i += 1
                continue
            }
            if line.hasPrefix("--- "), i + 2 < lines.count, lines[i + 1].hasPrefix("+++ "), lines[i + 2].hasPrefix("@@ ") {
                let a = pathOf(line.dropFirst(4)), b = pathOf(lines[i + 1].dropFirst(4))
                if inHeader, current != nil {
                    current?.oldPath = a
                    current?.newPath = b
                } else {
                    if let current { files.append(current) }
                    current = PatchFile(oldPath: a, newPath: b)
                }
                inHeader = false
                i += 2
                continue
            }
            if current != nil {
                if line.hasPrefix("@@ ") {
                    inHeader = false
                    if let header = HunkHeader(line) {
                        let (hunk, next) = body(of: header, in: lines, from: i + 1)
                        current?.hunks.append(hunk)
                        i = next
                        continue
                    }
                } else if inHeader {
                    headerLine(line, into: &current!)
                }
            }
            i += 1
        }
        if let current { files.append(current) }
        return files.map { file in
            guard file.status == .modified else { return file }
            var file = file
            switch (file.oldPath, file.newPath) {
            case (nil, .some): file.status = .added
            case (.some, nil): file.status = .deleted
            case (.some(let a), .some(let b)) where a != b: file.status = .renamed
            default: break
            }
            return file
        }
    }

    private struct HunkHeader {
        let oldStart: Int
        let oldCount: Int
        let newStart: Int
        let newCount: Int

        init?(_ line: Substring) {
            guard line.hasPrefix("@@ -"), let close = line.range(of: " @@") else { return nil }
            let ranges = line[line.index(line.startIndex, offsetBy: 4)..<close.lowerBound]
            guard let plus = ranges.range(of: " +") else { return nil }
            func range(_ text: Substring) -> (Int, Int)? {
                let parts = text.split(separator: ",", maxSplits: 1)
                guard let start = Int(parts[0]) else { return nil }
                guard parts.count == 2 else { return (start, 1) }
                guard let count = Int(parts[1]) else { return nil }
                return (start, count)
            }
            guard let old = range(ranges[..<plus.lowerBound]), let new = range(ranges[plus.upperBound...]) else { return nil }
            (oldStart, oldCount, newStart, newCount) = (old.0, old.1, new.0, new.1)
        }

        // A side with no lines names the line before the hunk.
        func first(_ start: Int, _ count: Int) -> Int { count == 0 ? start + 1 : max(start, 1) }
    }

    private static func body(of header: HunkHeader, in lines: [Substring], from start: Int) -> (DiffHunk, Int) {
        var old = header.first(header.oldStart, header.oldCount), new = header.first(header.newStart, header.newCount)
        var oldLeft = header.oldCount, newLeft = header.newCount
        var out: [DiffLine] = []
        var i = start
        while i < lines.count {
            let line = lines[i]
            if line.hasPrefix("\\") {
                i += 1
                continue
            }
            if oldLeft == 0 && newLeft == 0 { break }
            let text = String(line.dropFirst())
            switch line.first {
            case " "? where oldLeft > 0 && newLeft > 0, nil where i + 1 < lines.count && oldLeft > 0 && newLeft > 0:
                out.append(DiffLine(.same, text, old: old, new: new))
                old += 1
                new += 1
                oldLeft -= 1
                newLeft -= 1
            case "-"? where oldLeft > 0:
                out.append(DiffLine(.del, text, old: old))
                old += 1
                oldLeft -= 1
            case "+"? where newLeft > 0:
                out.append(DiffLine(.add, text, new: new))
                new += 1
                newLeft -= 1
            default:
                return (DiffHunk(oldStart: header.oldStart, newStart: header.newStart, lines: out), i)
            }
            i += 1
        }
        return (DiffHunk(oldStart: header.oldStart, newStart: header.newStart, lines: out), i)
    }

    private static func headerLine(_ line: Substring, into file: inout PatchFile) {
        func word(_ prefix: String) -> String? {
            line.hasPrefix(prefix) ? line.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces) : nil
        }
        if word("new file mode ") != nil {
            file.status = .added
            file.oldPath = nil
        } else if word("deleted file mode ") != nil {
            file.status = .deleted
            file.newPath = nil
        } else if let path = word("rename from ") {
            file.oldPath = unquote(path)
            file.status = .renamed
        } else if let path = word("rename to ") {
            file.newPath = unquote(path)
            file.status = .renamed
        } else if let path = word("copy from ") {
            file.oldPath = unquote(path)
            file.status = .copied
        } else if let path = word("copy to ") {
            file.newPath = unquote(path)
            file.status = .copied
        } else if line.hasPrefix("Binary files ") || line == "GIT binary patch" {
            file.binary = true
        }
    }

    private static func gitPaths(_ rest: Substring) -> (String?, String?) {
        if rest.hasPrefix("\""), let end = quotedEnd(rest) {
            let a = unquote(String(rest[..<end]))
            let b = unquote(rest[end...].trimmingCharacters(in: .whitespaces))
            return (stripPrefix(a), stripPrefix(b))
        }
        let half = rest.count / 2
        if rest.count % 2 == 1 {
            let a = rest.prefix(half), b = rest.suffix(half)
            if rest.dropFirst(half).first == " ", a.hasPrefix("a/"), b.hasPrefix("b/"), a.dropFirst(2) == b.dropFirst(2) {
                return (stripPrefix(String(a)), stripPrefix(String(b)))
            }
        }
        guard let at = rest.range(of: " b/") else { return (nil, nil) }
        return (stripPrefix(String(rest[..<at.lowerBound])), stripPrefix(String(rest[rest.index(after: at.lowerBound)...])))
    }

    private static func quotedEnd(_ s: Substring) -> String.Index? {
        var escaped = false
        var i = s.index(after: s.startIndex)
        while i < s.endIndex {
            let c = s[i]
            if escaped {
                escaped = false
            } else if c == "\\" {
                escaped = true
            } else if c == "\"" {
                return s.index(after: i)
            }
            i = s.index(after: i)
        }
        return nil
    }

    // Git quotes a path with unusual bytes and writes those bytes as octal escapes.
    private static func unquote(_ path: String) -> String {
        guard path.count >= 2, path.hasPrefix("\""), path.hasSuffix("\"") else { return path }
        var bytes: [UInt8] = []
        var it = Array(path.utf8.dropFirst().dropLast())[...]
        while let c = it.popFirst() {
            guard c == UInt8(ascii: "\\") else {
                bytes.append(c)
                continue
            }
            switch it.popFirst() {
            case UInt8(ascii: "n"): bytes.append(UInt8(ascii: "\n"))
            case UInt8(ascii: "t"): bytes.append(UInt8(ascii: "\t"))
            case UInt8(ascii: "r"): bytes.append(UInt8(ascii: "\r"))
            case let d? where (UInt8(ascii: "0")...UInt8(ascii: "7")).contains(d):
                var value = Int(d - UInt8(ascii: "0"))
                for _ in 0..<2 {
                    guard let e = it.first, (UInt8(ascii: "0")...UInt8(ascii: "7")).contains(e) else { break }
                    value = value * 8 + Int(e - UInt8(ascii: "0"))
                    it.removeFirst()
                }
                bytes.append(UInt8(truncatingIfNeeded: value))
            case let other?: bytes.append(other)
            case nil: bytes.append(UInt8(ascii: "\\"))
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private static func stripPrefix(_ path: String) -> String {
        let path = unquote(path)
        return path.hasPrefix("a/") || path.hasPrefix("b/") ? String(path.dropFirst(2)) : path
    }

    private static func pathOf(_ text: Substring) -> String? {
        let raw = text.hasPrefix("\"") ? text : text.split(separator: "\t", maxSplits: 1, omittingEmptySubsequences: false).first ?? text
        let path = raw.trimmingCharacters(in: .whitespaces)
        return path == "/dev/null" ? nil : stripPrefix(path)
    }
}
