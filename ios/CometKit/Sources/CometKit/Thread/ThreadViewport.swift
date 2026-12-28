import Foundation

// What the thread's scroll view shows of the thread. The scroll view reports its size without the header and the dock
// it runs under, so no inset comes off it. Its offset counts from the edge under the header, so the top inset adds to it.
public struct ThreadViewport: Sendable, Equatable {
    public let content: CGFloat
    public let top: CGFloat
    public let height: CGFloat

    public init(content: CGFloat, offset: CGFloat, topInset: CGFloat, height: CGFloat) {
        self.content = content
        top = offset + topInset
        self.height = height
    }

    public var below: CGFloat { content - (top + height) }

    public enum End: Sendable {
        case top
        case bottom
    }

    // The end of the thread that a scroll went past.
    public var past: End? {
        if top < -1 || (content <= height && top > 1) { return .top }
        return content > height && below < -1 ? .bottom : nil
    }

    public func atEnd(slack: CGFloat) -> Bool { below <= slack }

    public func far(screens: CGFloat) -> Bool { below > height * screens }
}
