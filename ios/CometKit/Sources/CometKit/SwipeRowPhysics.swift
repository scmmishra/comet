import Foundation

// Offsets are in points, negative to the left. Velocities are in points per second.
public enum SwipeRowPhysics {
    public enum Rest: Sendable, Equatable {
        case closed
        case open
        case fullSwipe
    }

    public static let fullSwipeFraction = 0.6
    public static let returnFlickVelocity = 300.0
    static let decelerationRate = 0.99

    public static func rest(offset: Double, velocity: Double, openWidth: Double, rowWidth: Double) -> Rest {
        let distance = -offset
        let leftward = -velocity
        if rowWidth > 0, distance >= rowWidth * fullSwipeFraction, leftward > -returnFlickVelocity {
            return .fullSwipe
        }
        return distance + project(leftward) >= openWidth / 2 ? .open : .closed
    }

    // The resting point of a flick, from Apple's "Designing Fluid Interfaces" sample code.
    static func project(_ velocity: Double) -> Double {
        velocity / 1000 * decelerationRate / (1 - decelerationRate)
    }

    public static func trackedOffset(_ finger: Double, openWidth: Double, rowWidth: Double) -> Double {
        if finger > 0 {
            return rubberBand(finger, dimension: rowWidth, constant: 0.55)
        }
        let distance = -finger
        guard distance > openWidth else { return finger }
        // Light resistance past the open position, so a full swipe stays within reach.
        return -(openWidth + rubberBand(distance - openWidth, dimension: rowWidth * 2, constant: 1))
    }

    static func rubberBand(_ overshoot: Double, dimension: Double, constant: Double) -> Double {
        guard dimension > 0 else { return 0 }
        return overshoot * dimension * constant / (dimension + constant * overshoot)
    }

    public struct Spring: Sendable, Equatable {
        public let from: Double
        public let velocity: Double
        public let to: Double
        public let response: Double
        public let damping: Double

        public init(from: Double, velocity: Double, to: Double, response: Double, damping: Double) {
            self.from = from
            self.velocity = velocity
            self.to = to
            self.response = response
            self.damping = min(max(damping, 0.05), 1)
        }

        private var omega: Double { 2 * .pi / response }
        private var dampedOmega: Double { omega * (1 - damping * damping).squareRoot() }
        private var c1: Double { from - to }
        private var c2: Double {
            damping >= 1 ? velocity + omega * c1 : (velocity + damping * omega * c1) / dampedOmega
        }

        public func value(at t: Double) -> Double {
            if damping >= 1 {
                return to + (c1 + c2 * t) * exp(-omega * t)
            }
            let decay = exp(-damping * omega * t)
            return to + decay * (c1 * cos(dampedOmega * t) + c2 * sin(dampedOmega * t))
        }

        public func velocity(at t: Double) -> Double {
            if damping >= 1 {
                return exp(-omega * t) * (c2 - omega * (c1 + c2 * t))
            }
            let decay = exp(-damping * omega * t)
            let cosine = cos(dampedOmega * t)
            let sine = sin(dampedOmega * t)
            return decay * (-damping * omega * (c1 * cosine + c2 * sine) + dampedOmega * (c2 * cosine - c1 * sine))
        }

        // The time after which the motion stays within half a point of the target.
        public var duration: Double {
            let step = 1.0 / 120
            var t = 0.0
            while t < 3 {
                let envelope = damping >= 1
                    ? (abs(c1) + abs(c2) * t) * exp(-omega * t)
                    : (c1 * c1 + c2 * c2).squareRoot() * exp(-damping * omega * t)
                if envelope < 0.5 { return t }
                t += step
            }
            return t
        }
    }
}
