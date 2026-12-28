import Foundation

struct SyntaxScanner {
    private enum Open {
        case comment(depth: Int)
        case string(close: [UInt8], escapes: Bool)
    }

    private let grammar: Grammar
    // The language of a page's script or style, and the words that end it.
    private var embedded: (grammar: Grammar, close: [UInt8])?
    // The name of the tag the text is in.
    private var tag: String?
    private var open: Open?

    // The line being read.
    private var line: [UInt8] = []
    private var spans: [SyntaxSpan] = []
    private var at = 0

    init(_ grammar: Grammar, insideComment: Bool = false) {
        self.grammar = grammar
        if insideComment { open = .comment(depth: 1) }
    }

    mutating func scan(_ text: String) -> [SyntaxSpan] {
        line = Array(text.utf8)
        guard line.count <= Highlighter.maxLineLength else { return [] }
        spans = []
        at = 0
        if grammar.markup { markup() } else { code(grammar, upTo: line.count) }
        return spans
    }

    private mutating func add(_ role: SyntaxRole, from start: Int) {
        guard at > start else { return }
        // Two strings with nothing between them are one, as SQL writes a quote inside a string.
        if let last = spans.last, last.role == role, last.range.upperBound == start {
            spans[spans.count - 1] = SyntaxSpan(range: last.range.lowerBound..<at, role: role)
        } else {
            spans.append(SyntaxSpan(range: start..<at, role: role))
        }
    }

    // MARK: - Code

    private mutating func code(_ grammar: Grammar, upTo end: Int) {
        let start = at
        if let open { finish(open, grammar, upTo: end) }
        if at == 0 && grammar.keys == .yaml { return yaml(grammar, upTo: end) }
        if at == 0 && grammar.keys == .toml { tomlKey(upTo: end) }
        if case .line = grammar.hash, start == 0, at == 0 { directive(grammar, upTo: end) }
        var declares = false
        while at < end {
            let byte = line[at], from = at
            if startsComment(grammar, upTo: end) {
                at = end
                add(.comment, from: from)
            } else if let block = grammar.block, has(block.open, at: at, upTo: end) {
                at += block.open.count
                closeComment(block, depth: 1, from: from, upTo: end)
            } else if string(grammar, upTo: end) {
                if grammar.keys == .json, spans.last?.role == .string, byteAfterSpaces(from: at, upTo: end) == UInt8(ascii: ":"), let key = spans.popLast() {
                    spans.append(SyntaxSpan(range: key.range, role: .property))
                }
            } else if hash(grammar, upTo: end) || sigil(grammar, upTo: end) {
                continue
            } else if isDigit(byte), from == 0 || !isWord(line[from - 1]) {
                number(unit: grammar.keys == .css, upTo: end)
                add(.number, from: from)
            } else if isWord(byte) {
                declares = word(grammar, declared: declares, upTo: end)
            } else {
                at += 1
            }
        }
    }

    private mutating func word(_ grammar: Grammar, declared: Bool, upTo end: Int) -> Bool {
        let from = at, css = grammar.keys == .css
        while at < end, isWord(line[at]) || (css && line[at] == UInt8(ascii: "-")) { at += 1 }
        let text = String(decoding: line[from..<at], as: UTF8.self)
        if at < end, grammar.prefixes.contains(text), quotes(at: at, upTo: end) || (line[at] == UInt8(ascii: "#") && grammar.lifetimes) {
            if string(grammar, upTo: end, from: from) { return false }
        }
        let member = from > 0 && line[from - 1] == UInt8(ascii: ".") && !(from > 1 && line[from - 2] == UInt8(ascii: "."))
        let known = grammar.anyCase ? text.lowercased() : text
        if !member && grammar.keywords.contains(known) {
            add(.keyword, from: from)
            return Grammar.declaring.contains(text)
        }
        if css {
            if isProperty(upTo: end) { add(.property, from: from) } else if at < end, line[at] == UInt8(ascii: "(") { add(.function, from: from) }
            return false
        }
        if grammar.types.contains(known) {
            add(.type, from: from)
        } else if declared {
            add(.function, from: from)
        } else if grammar.capitalTypes, let first = text.utf8.first, (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains(first), !text.contains("_") || text.utf8.contains(where: { $0 >= UInt8(ascii: "a") }) {
            // `MAX_SIZE` is a constant.
            add(.type, from: from)
        } else if grammar.calls, at < end {
            // A Rust macro is called as `name!(`.
            if grammar.lifetimes, line[at] == UInt8(ascii: "!"), at + 1 < end, "([{".utf8.contains(line[at + 1]) { at += 1 }
            if line[at] == UInt8(ascii: "(") || line[at - 1] == UInt8(ascii: "!") { add(.function, from: from) }
        }
        return false
    }

    private mutating func number(unit: Bool, upTo end: Int) {
        let from = at, hex = at + 1 < end && line[at] == UInt8(ascii: "0") && line[at + 1] | 0x20 == UInt8(ascii: "x")
        while at < end {
            let byte = line[at], next = at + 1 < end ? line[at + 1] : 0
            let exponent = (byte == UInt8(ascii: "+") || byte == UInt8(ascii: "-")) && at > from && line[at - 1] | 0x20 == UInt8(ascii: "e") && !hex && isDigit(next)
            guard isWord(byte) || (byte == UInt8(ascii: ".") && isDigit(next)) || exponent else { break }
            at += 1
        }
        if unit, at < end, line[at] == UInt8(ascii: "%") { at += 1 }
    }

    // `@name` and `$name`.
    private mutating func sigil(_ grammar: Grammar, upTo end: Int) -> Bool {
        let from = at
        if line[at] == UInt8(ascii: "@"), let role = grammar.at, from == 0 || !isWord(line[from - 1]) {
            var next = at + 1
            if role == .property, next < end, line[next] == UInt8(ascii: "@") { next += 1 }
            guard next < end, isWord(line[next]) else { return false }
            at = next
            while at < end, isWord(line[at]) || (role == .attribute && "-.".utf8.contains(line[at]) && at + 1 < end && isWord(line[at + 1])) { at += 1 }
            add(role, from: from)
            return true
        }
        guard grammar.dollarVariables, line[at] == UInt8(ascii: "$"), at + 1 < end else { return false }
        let next = line[at + 1]
        if next == UInt8(ascii: "{"), let close = line[at..<end].firstIndex(of: UInt8(ascii: "}")) {
            at = close + 1
        } else if isWord(next) {
            at += 1
            while at < end, isWord(line[at]) { at += 1 }
        } else if "#?!@*$-".utf8.contains(next) {
            at += 2
        } else {
            return false
        }
        add(.property, from: from)
        return true
    }

    private mutating func hash(_ grammar: Grammar, upTo end: Int) -> Bool {
        guard line[at] == UInt8(ascii: "#"), at + 1 < end else { return false }
        let from = at
        switch grammar.hash {
        case .bracket:
            let inner = line[at + 1] == UInt8(ascii: "!") ? at + 2 : at + 1
            guard inner < end, line[inner] == UInt8(ascii: "[") else { return false }
            var depth = 0
            while at < end {
                if line[at] == UInt8(ascii: "[") { depth += 1 }
                if line[at] == UInt8(ascii: "]") { depth -= 1 }
                at += 1
                if depth == 0 && at > inner { break }
            }
            add(.attribute, from: from)
        case .word:
            guard isWord(line[at + 1]) else { return false }
            at += 1
            while at < end, isWord(line[at]) { at += 1 }
            add(.attribute, from: from)
        case .color:
            var stop = at + 1
            while stop < end, isHexDigit(line[stop]) { stop += 1 }
            guard (3...8).contains(stop - at - 1), stop == end || !isWord(line[stop]), !opensBlock(from: stop, upTo: end) else { return false }
            at = stop
            add(.number, from: from)
        case .none, .line:
            return false
        }
        return true
    }

    // C's `#include`, up to a comment.
    private mutating func directive(_ grammar: Grammar, upTo end: Int) {
        guard let first = line[..<end].firstIndex(where: { !isSpace($0) }), line[first] == UInt8(ascii: "#") else { return }
        at = first
        while at < end, !startsComment(grammar, upTo: end), grammar.block.map({ !has($0.open, at: at, upTo: end) }) ?? true { at += 1 }
        while at > first, isSpace(line[at - 1]) { at -= 1 }
        add(.attribute, from: first)
    }

    // MARK: - Comments and strings

    private func startsComment(_ grammar: Grammar, upTo end: Int) -> Bool {
        guard let mark = grammar.lineComments.first(where: { has($0, at: at, upTo: end) }) else { return false }
        // Lua opens a block comment with its line comment, and Rust's `#[` is no comment in PHP either.
        if let block = grammar.block, block.open.count > mark.count, has(block.open, at: at, upTo: end) { return false }
        if case .bracket = grammar.hash, mark == [UInt8(ascii: "#")], at + 1 < end, line[at + 1] == UInt8(ascii: "[") { return false }
        return !grammar.commentsAfterSpace || at == 0 || isSpace(line[at - 1])
    }

    private mutating func finish(_ open: Open, _ grammar: Grammar, upTo end: Int) {
        let from = at
        self.open = nil
        switch open {
        case .comment(let depth):
            if let block = grammar.block { closeComment(block, depth: depth, from: from, upTo: end) }
        case .string(let close, let escapes):
            closeString(close, multiline: true, escapes: escapes, from: from, upTo: end)
        }
    }

    private mutating func closeComment(_ block: Grammar.Block, depth: Int, from: Int, upTo end: Int) {
        var depth = depth
        while at < end {
            if has(block.close, at: at, upTo: end) {
                at += block.close.count
                depth -= 1
                if depth == 0 { return add(.comment, from: from) }
            } else if block.nests, has(block.open, at: at, upTo: end) {
                at += block.open.count
                depth += 1
            } else {
                at += 1
            }
        }
        open = .comment(depth: depth)
        add(.comment, from: from)
    }

    private func quotes(at place: Int, upTo end: Int) -> Bool { place < end && (line[place] == UInt8(ascii: "\"") || line[place] == UInt8(ascii: "'")) }

    private mutating func string(_ grammar: Grammar, upTo end: Int, from start: Int? = nil) -> Bool {
        let from = start ?? at
        // `#"…"#` in Swift and `r#"…"#` in Rust end at a quote with as many marks after it.
        var hashes = 0
        while at + hashes < end, line[at + hashes] == UInt8(ascii: "#") { hashes += 1 }
        let swift = if case .word = grammar.hash { true } else { false }
        if hashes > 0 {
            guard swift || start != nil, let quote = grammar.quotes.first(where: { has($0.open, at: at + hashes, upTo: end) }) else { return false }
            at += hashes + quote.open.count
            closeString(quote.close + Array(repeating: UInt8(ascii: "#"), count: hashes), multiline: quote.multiline, escapes: false, from: from, upTo: end)
            return true
        }
        if grammar.lifetimes, line[at] == UInt8(ascii: "'") { return character(upTo: end, from: from) }
        guard let quote = grammar.quotes.first(where: { has($0.open, at: at, upTo: end) }) else { return false }
        at += quote.open.count
        closeString(quote.close, multiline: quote.multiline, escapes: quote.escapes, from: from, upTo: end)
        return true
    }

    private mutating func closeString(_ close: [UInt8], multiline: Bool, escapes: Bool, from: Int, upTo end: Int) {
        while at < end {
            if escapes, line[at] == UInt8(ascii: "\\") {
                at = min(at + 2, end)
            } else if has(close, at: at, upTo: end) {
                at += close.count
                return add(.string, from: from)
            } else {
                at += 1
            }
        }
        if multiline { open = .string(close: close, escapes: escapes) }
        add(.string, from: from)
    }

    // A Rust character, or a lifetime, which stays plain.
    private mutating func character(upTo end: Int, from: Int) -> Bool {
        var stop = at + 1
        if stop < end, line[stop] == UInt8(ascii: "\\") {
            stop += 2
            while stop < end, line[stop] != UInt8(ascii: "'") { stop += 1 }
        } else {
            stop += 1
            while stop < end, line[stop] & 0xC0 == 0x80 { stop += 1 }
        }
        if stop < end, line[stop] == UInt8(ascii: "'") {
            at = stop + 1
            add(.string, from: from)
        } else {
            at += 1
            while at < end, isWord(line[at]) { at += 1 }
        }
        return true
    }

    // MARK: - Keys

    private mutating func yaml(_ grammar: Grammar, upTo end: Int) {
        while at < end, isSpace(line[at]) || (line[at] == UInt8(ascii: "-") && at + 1 < end && isSpace(line[at + 1])) { at += 1 }
        let start = at
        if start < end, !"#[{&*!|>%".utf8.contains(line[start]) {
            var stop = start
            while stop < end, !(line[stop] == UInt8(ascii: ":") && (stop + 1 == end || isSpace(line[stop + 1]))), !(line[stop] == UInt8(ascii: "#") && stop > start && isSpace(line[stop - 1])) { stop += 1 }
            if stop < end, line[stop] == UInt8(ascii: ":") {
                at = stop
                add(.property, from: start)
                at += 1
            }
        }
        while at < end, isSpace(line[at]) { at += 1 }
        // A quote in the middle of a plain value is part of its text.
        let value = at, flows = value < end && "[{".utf8.contains(line[value])
        var last = value
        while at < end {
            let from = at
            if startsComment(grammar, upTo: end) {
                at = end
                add(.comment, from: from)
            } else if from == value || (flows && " [{,:".utf8.contains(line[from - 1])), string(grammar, upTo: end) {
                last = at
            } else {
                at += 1
                if !isSpace(line[from]) { last = at }
            }
        }
        // Only a whole value is a number or a word of YAML's own. In any other value they are part of a text.
        let text = String(decoding: line[value..<last], as: UTF8.self)
        let role: SyntaxRole? = grammar.keywords.contains(text.lowercased()) ? .keyword : text.wholeMatch(of: /[-+]?[0-9][0-9_]*(\.[0-9]+)?([eE][-+]?[0-9]+)?/) != nil ? .number : nil
        if let role {
            let place = spans.firstIndex { $0.range.lowerBound >= last } ?? spans.count
            spans.insert(SyntaxSpan(range: value..<last, role: role), at: place)
        }
    }

    private mutating func tomlKey(upTo end: Int) {
        guard let start = line[..<end].firstIndex(where: { !isSpace($0) }) else { return }
        if line[start] == UInt8(ascii: "["), let close = line[start..<end].lastIndex(of: UInt8(ascii: "]")) {
            at = close + 1
            return add(.type, from: start)
        }
        guard isWord(line[start]) || line[start] == UInt8(ascii: "\""), let equals = line[start..<end].firstIndex(of: UInt8(ascii: "=")) else { return }
        at = equals
        while at > start, isSpace(line[at - 1]) { at -= 1 }
        add(.property, from: start)
        at = equals + 1
    }

    // `color: red` names a property, and `a:hover {` a selector.
    private func isProperty(upTo end: Int) -> Bool {
        var colon = at
        while colon < end, isSpace(line[colon]) { colon += 1 }
        return colon < end && line[colon] == UInt8(ascii: ":") && !opensBlock(from: colon, upTo: end)
    }

    private func opensBlock(from: Int, upTo end: Int) -> Bool {
        line[from..<end].first { ";{})".utf8.contains($0) } == UInt8(ascii: "{")
    }

    // MARK: - Markup

    private mutating func markup() {
        let end = line.count
        while at < end {
            let from = at
            if let page = embedded {
                let stop = place(of: page.close, from: at) ?? end
                code(page.grammar, upTo: stop)
                if stop < end { (embedded, open) = (nil, nil) }
                at = stop
            } else if let open {
                finish(open, grammar, upTo: end)
            } else if let name = tag {
                if line[at] == UInt8(ascii: ">") {
                    tag = nil
                    let closed = at > 0 && line[at - 1] == UInt8(ascii: "/")
                    if !closed, name == "script" || name == "style" {
                        embedded = Grammar.named(name == "script" ? "ts" : "css").map { ($0, Array("</\(name)".utf8)) }
                    }
                    at += 1
                } else if string(grammar, upTo: end) {
                    continue
                } else if isWord(line[at]) || "@:".utf8.contains(line[at]) {
                    while at < end, !isSpace(line[at]), !"=>\"'/".utf8.contains(line[at]) { at += 1 }
                    add(.property, from: from)
                } else {
                    at += 1
                }
            } else if let block = grammar.block, has(block.open, at: at, upTo: end) {
                at += block.open.count
                closeComment(block, depth: 1, from: from, upTo: end)
            } else if line[at] == UInt8(ascii: "<") {
                at += 1
                let closing = at < end && line[at] == UInt8(ascii: "/")
                if closing { at += 1 }
                let name = at
                guard at < end, isWord(line[at]), !isDigit(line[at]) else { continue }
                while at < end, isWord(line[at]) || "-:.".utf8.contains(line[at]) { at += 1 }
                add(.keyword, from: name)
                tag = closing ? "" : String(decoding: line[name..<at], as: UTF8.self).lowercased()
            } else {
                at += 1
            }
        }
    }

    // MARK: - Bytes

    private func place(of words: [UInt8], from start: Int) -> Int? {
        guard line.count >= words.count, start <= line.count - words.count else { return nil }
        return (start...(line.count - words.count)).first { has(words, at: $0, upTo: line.count) }
    }

    private func has(_ mark: [UInt8], at place: Int, upTo end: Int) -> Bool {
        guard place + mark.count <= end else { return false }
        for offset in mark.indices where line[place + offset] != mark[offset] { return false }
        return true
    }

    private func byteAfterSpaces(from start: Int, upTo end: Int) -> UInt8? { line[start..<end].first { !isSpace($0) } }
    private func isSpace(_ byte: UInt8) -> Bool { byte == UInt8(ascii: " ") || byte == UInt8(ascii: "\t") }
    private func isDigit(_ byte: UInt8) -> Bool { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) }
    private func isHexDigit(_ byte: UInt8) -> Bool { isDigit(byte) || (UInt8(ascii: "a")...UInt8(ascii: "f")).contains(byte | 0x20) }

    // Any byte past ASCII is part of a letter, so a character is never cut in two.
    private func isWord(_ byte: UInt8) -> Bool {
        isDigit(byte) || (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(byte | 0x20) || byte == UInt8(ascii: "_") || byte >= 0x80
    }
}
