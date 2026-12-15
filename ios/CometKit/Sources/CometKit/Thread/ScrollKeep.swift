import Foundation

// The thread's lines change under the reader: older items arrive above, and a turn that ends folds its steps and its
// interim messages into one line. The thread holds one line where it was, so what the user reads stays still. At the
// end of the thread the end rule wins: the thread keeps following its end.
public enum ScrollKeep {
    public struct Line: Sendable, Equatable {
        // From the top of the scroll view, which runs under the header.
        public let top: CGFloat
        public let height: CGFloat

        public init(top: CGFloat, height: CGFloat) {
            self.top = top
            self.height = height
        }
    }

    // The line to hold when the lines change from `before` to `after`, and where its top goes. It is the reader's line
    // if that is still there, else the next line on screen that is. When every line on screen is gone, as when the turn
    // being read folds, the next line of the thread that is still there takes the reader's place. Lines added at the
    // end move nothing, so they hold nothing.
    public static func hold(before: [String], after: [String], onScreen lines: [String: Line], pinned: Bool, scrolling: Bool) -> (id: String, line: Line)? {
        guard before != after, !after.starts(with: before), let reader = anchor(lines, pinned: pinned, scrolling: scrolling) else { return nil }
        let kept = Set(after)
        let onScreen = lines.filter { kept.contains($0.key) && $0.value.top >= reader.line.top }.min { $0.value.top < $1.value.top }
        if let onScreen { return (onScreen.key, onScreen.value) }
        guard let place = before.firstIndex(of: reader.id) else { return nil }
        guard let next = before[place...].first(where: kept.contains) ?? before[..<place].last(where: kept.contains) else { return nil }
        return (next, Line(top: max(0, reader.line.top), height: 0))
    }

    // The reader's line: the first one that starts below the top of the scroll view, else the one that runs over it.
    // Nil while the thread follows its end, or while the user's finger moves it.
    static func anchor(_ lines: [String: Line], pinned: Bool, scrolling: Bool) -> (id: String, line: Line)? {
        guard !pinned, !scrolling else { return nil }
        let starting = lines.filter { $0.value.top >= 0 }.min { $0.value.top < $1.value.top }
        let over = lines.max { $0.value.top < $1.value.top }
        return (starting ?? over).map { ($0.key, $0.value) }
    }

    // The unit point that puts the line back at its top. A scroll to a line lines up the same unit point of the line
    // and of the scroll view, so the line's top lands at y × (height of the scroll view − height of the line).
    public static func unitY(for line: Line, in height: CGFloat) -> CGFloat {
        let room = height - line.height
        return abs(room) < 1 ? 0 : line.top / room
    }
}
