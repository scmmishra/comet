import Foundation

// A swipe to the right that closes a panel, such as Space details or the past threads over the sidebar. Offsets are in
// points from the panel's place, positive to the right. Velocities are in points per second. Times are in seconds.
public struct PanelSwipe: Sendable, Equatable {
    public enum Release: Sendable, Equatable {
        case close
        case stay
    }

    public struct Settle: Sendable, Equatable {
        public let spring: SwipeRowPhysics.Spring
        public let start: Double
        public let closes: Bool
    }

    public static let closeFraction = 0.5
    public static let response = 0.3
    static let resistance = 0.55

    public var width: Double = 0
    public private(set) var dragOffset: Double?
    public private(set) var settle: Settle?
    private var grabbedAt: Double?

    public init() {}

    // The projected end of the drag decides, so a flick closes from a short drag, and a flick back keeps the panel.
    public static func release(offset: Double, velocity: Double, width: Double) -> Release {
        offset + SwipeRowPhysics.project(velocity) >= width * closeFraction ? .close : .stay
    }

    // The finger's velocity for what moves along with the panel, as a share of the distance it has to cover. Past this
    // cap a spring with no bounce overshoots.
    public static func followVelocity(_ velocity: Double, over distance: Double) -> Double {
        guard distance > 0 else { return 0 }
        return min(max(velocity / distance, 0), 2 * .pi / response)
    }

    // The panel follows the finger to the right. To the left of its place it resists.
    public func tracked(_ finger: Double) -> Double {
        finger >= 0 ? finger : -SwipeRowPhysics.rubberBand(-finger, dimension: width, constant: Self.resistance)
    }

    public var moving: Bool { dragOffset != nil || settle != nil }

    public func offset(at time: Double) -> Double {
        if let dragOffset { return dragOffset }
        if let settle { return settle.spring.value(at: time - settle.start) }
        return 0
    }

    // A drag starts to the right, or either way while the panel is away from its place, so it can be caught.
    public func canBegin(_ translation: Double, at time: Double) -> Bool {
        translation > 0 || offset(at: time) != 0
    }

    public mutating func begin(at time: Double) {
        grabbedAt = offset(at: time)
        settle = nil
    }

    public mutating func move(_ translation: Double) {
        guard let grabbedAt else { return }
        dragOffset = tracked(grabbedAt + translation)
    }

    // With Reduce Motion on, nothing springs: the caller fades the panel out, or it goes back to its place at once.
    public mutating func end(_ translation: Double, velocity: Double, at time: Double, reduceMotion: Bool) -> Release {
        move(translation)
        let released = dragOffset ?? 0
        grabbedAt = nil
        dragOffset = nil
        let release = Self.release(offset: released, velocity: velocity, width: width)
        if reduceMotion {
            dragOffset = release == .close ? released : nil
            return release
        }
        let target = release == .close ? width : 0
        settle = Settle(
            spring: SwipeRowPhysics.Spring(from: released, velocity: velocity, to: target, response: Self.response, damping: 1),
            start: time,
            closes: release == .close
        )
        return release
    }

    // The settle that ran to its end, if it is still the current one. The caller closes the panel when it closes.
    public mutating func finish(_ ended: Settle) -> Bool {
        guard settle == ended else { return false }
        settle = nil
        if ended.closes { dragOffset = width }
        return ended.closes
    }

    public mutating func reset() {
        grabbedAt = nil
        dragOffset = nil
        settle = nil
    }
}
