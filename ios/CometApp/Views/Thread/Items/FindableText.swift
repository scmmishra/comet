import CometKit
import SwiftUI

extension EnvironmentValues {
    @Entry var findMarks = FindMarks()
}

extension View {
    // Says where in its item the texts inside sit, as `ThreadFind.Place` counts them.
    func findPlace(_ place: Int...) -> some View {
        transformEnvironment(\.findMarks) { $0.place += place }
    }
}

// Where the current match shows in its line of the thread.
nonisolated struct FoundSpot: Equatable {
    static let line = "thread-line"

    // The search that shows it. A step back to the same match is another one.
    let shows: Int
    // The bottom of the words.
    let y: CGFloat
    let lineHeight: CGFloat
}

nonisolated struct FoundSpotKey: PreferenceKey {
    static let defaultValue: FoundSpot? = nil

    static func reduce(value: inout FoundSpot?, nextValue: () -> FoundSpot?) {
        value = value ?? nextValue()
    }
}

// A text that Find in Thread searches. It marks the matches, and reports where the current one shows.
struct FindableText: View {
    @Environment(\.findMarks) private var marks
    private let text: AttributedString

    init(_ text: AttributedString) {
        self.text = text
    }

    var body: some View {
        if marks.isEmpty {
            Text(text)
        } else {
            let (marked, toCurrent) = marked
            Text(marked)
                .background(alignment: .topLeading) {
                    if let toCurrent { spot(after: toCurrent) }
                }
        }
    }

    // The text up to the current match wraps as the whole does, so its height is where the match shows.
    private func spot(after words: AttributedString) -> some View {
        Text(words)
            .fixedSize(horizontal: false, vertical: true)
            .hidden()
            .overlay {
                GeometryReader { proxy in
                    let line = proxy.bounds(of: .named(FoundSpot.line)) ?? .zero
                    Color.clear.preference(key: FoundSpotKey.self, value: FoundSpot(shows: marks.shows, y: proxy.size.height - line.minY, lineHeight: line.height))
                }
            }
    }

    private var marked: (text: AttributedString, toCurrent: AttributedString?) {
        var out = text
        var toCurrent: AttributedString?
        for (range, current) in marks.ranges(in: String(text.characters)) {
            guard let lower = AttributedString.Index(range.lowerBound, within: out), let upper = AttributedString.Index(range.upperBound, within: out) else { continue }
            out[lower..<upper].backgroundColor = current ? CometTheme.foundCurrent : CometTheme.found
            out[lower..<upper].foregroundColor = current ? CometTheme.onFoundCurrent : CometTheme.fg
            if current { toCurrent = AttributedString(text[..<upper]) }
        }
        return (out, toCurrent)
    }
}
