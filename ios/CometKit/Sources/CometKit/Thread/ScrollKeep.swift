import Foundation

// Older items arrive above and between the lines on screen. The thread holds one line where it was, so what the user
// reads stays still. At the end of the thread the end rule wins: the thread keeps following its end.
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

    // The line to hold: the first one that starts below the top of the scroll view, else the one that runs over it.
    // Nil while the thread follows its end, or while the user's finger moves it.
    public static func anchor(_ lines: [String: Line], pinned: Bool, scrolling: Bool) -> (id: String, line: Line)? {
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
