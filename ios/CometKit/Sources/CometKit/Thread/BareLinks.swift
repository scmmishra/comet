import Foundation

public enum BareLinks {
    private static let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    public static func attributed(_ text: String) -> AttributedString {
        var result = AttributedString(text)
        guard let detector else { return result }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        for match in detector.matches(in: text, options: [], range: range) {
            guard let url = match.url, let swiftRange = Range(match.range, in: text) else { continue }
            let slice = text[swiftRange]
            let lowerSlice = slice.lowercased()
            // NSDataDetector links bare filenames like `main.rs` because `.rs` is a TLD.
            guard lowerSlice.hasPrefix("http://") || lowerSlice.hasPrefix("https://") else { continue }
            guard let lower = AttributedString.Index(swiftRange.lowerBound, within: result),
                  let upper = AttributedString.Index(swiftRange.upperBound, within: result)
            else { continue }
            result[lower..<upper].link = url
        }
        return result
    }
}
