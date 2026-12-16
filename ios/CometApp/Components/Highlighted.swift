import SwiftUI

// Marks each place a search query matches, in the accent colour.
func highlighted(_ text: String, query: String, size: CGFloat, at dynamicTypeSize: DynamicTypeSize) -> AttributedString {
    var result = AttributedString()
    var rest = text[...]
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    while !query.isEmpty, let match = rest.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) {
        result += AttributedString(rest[..<match.lowerBound])
        var marked = AttributedString(rest[match])
        marked.foregroundColor = CometTheme.accent
        marked.font = .comet(size, weight: .semibold, at: dynamicTypeSize)
        result += marked
        rest = rest[match.upperBound...]
    }
    result += AttributedString(rest)
    return result
}
