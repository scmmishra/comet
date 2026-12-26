import Foundation

// BeautifulMermaid skips named `bar "Name" [...]` / `line "Name" [...]` lines and splits quoted x-axis categories on commas.
public struct MermaidXYChart: Sendable, Equatable {
    public struct Series: Sendable, Equatable {
        public enum Kind: Sendable, Equatable {
            case bar
            case line
        }

        public let kind: Kind
        public let name: String?

        public init(kind: Kind, name: String?) {
            self.kind = kind
            self.name = name
        }
    }

    public let sanitizedSource: String
    public let series: [Series]
    public let xCategories: [String]?

    private static let headerPattern = #/(?i)^xychart(-beta)?\b/#
    private static let namedSeriesPattern = #/(?i)^(\s*)(bar|line)\s+"([^"]*)"\s*(\[[^\]]+\])\s*$/#
    private static let unnamedSeriesPattern = #/(?i)^(\s*)(bar|line)\s*(\[[^\]]+\])\s*$/#
    private static let xAxisPattern = #/(?i)^(\s*x-axis(?:\s+"[^"]*")?\s*)\[([^\]]+)\]\s*$/#

    public static func parse(_ source: String) -> MermaidXYChart? {
        let lines = source.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard let first = lines.first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }),
              first.trimmingCharacters(in: .whitespaces).prefixMatch(of: headerPattern) != nil
        else { return nil }

        var sanitized: [String] = []
        sanitized.reserveCapacity(lines.count)
        var series: [Series] = []
        var xCategories: [String]?

        for line in lines {
            if let match = line.wholeMatch(of: namedSeriesPattern) {
                let indent = match.1
                let kindWord = match.2.lowercased()
                let name = String(match.3)
                let values = match.4
                series.append(Series(kind: kindWord == "bar" ? .bar : .line, name: name.isEmpty ? nil : name))
                sanitized.append("\(indent)\(kindWord) \(values)")
            } else if let match = line.wholeMatch(of: unnamedSeriesPattern) {
                let kindWord = match.2.lowercased()
                series.append(Series(kind: kindWord == "bar" ? .bar : .line, name: nil))
                sanitized.append(line)
            } else if let match = line.wholeMatch(of: xAxisPattern) {
                let categories = parseCategories(String(match.2))
                xCategories = categories
                let placeholders = categories.indices.map { "c\($0)" }.joined(separator: ", ")
                sanitized.append("\(match.1)[\(placeholders)]")
            } else {
                sanitized.append(line)
            }
        }

        return MermaidXYChart(
            sanitizedSource: sanitized.joined(separator: "\n"),
            series: series,
            xCategories: xCategories
        )
    }

    private static func parseCategories(_ raw: String) -> [String] {
        var result: [String] = []
        var current = ""
        var inQuotes = false
        for char in raw {
            if char == "\"" {
                inQuotes.toggle()
            } else if char == ",", !inQuotes {
                result.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(char)
            }
        }
        let tail = current.trimmingCharacters(in: .whitespaces)
        if !tail.isEmpty || !result.isEmpty {
            result.append(tail)
        }
        return result
    }
}
