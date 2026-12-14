import Foundation

// A message sent while the agent works either steers it or waits in the queue. A tap on Send takes the user's default,
// and the menu or a swipe up takes the other, as Return and Command-Return do on the Mac. The core queues a slash
// command whatever it is asked (`followUpFor`), and queues everything for an agent that cannot steer, so neither gets a
// second choice.
public struct FollowUpChoice: Sendable, Equatable {
    public let main: FollowUp
    public let other: FollowUp?

    public init(text: String, preferred: FollowUp, agentSteers: Bool) {
        if !agentSteers || Self.isSlashCommand(text) {
            main = .queue
            other = nil
        } else {
            main = preferred
            other = preferred == .steer ? .queue : .steer
        }
    }

    // The core's `isSlashCommand`: a message that starts with a `/` word.
    static func isSlashCommand(_ text: String) -> Bool {
        text.firstMatch(of: #/^\s*/[^\s/]*(\s|$)/#) != nil
    }
}

// The swipe up on Send. Distances are in points, upward positive. Velocities are in points per second, upward positive.
public enum SendSwipe {
    public enum Release: Sendable, Equatable {
        case cancel
        case send(FollowUp)
    }

    // Movement under this is a tap or a long press.
    public static let slop = 10.0
    // About one button's height of travel arms the other choice.
    public static let threshold = 44.0
    // A finger that wanders this far sideways cancels the swipe.
    public static let sidewaysLimit = 60.0
    // Past the threshold the button follows a third of the finger's travel, to a soft limit.
    static let friction = 1.0 / 3
    static let softLimit = 40.0

    // A drag starts once the finger has moved past the slop, upward and more up than sideways.
    public static func begins(up: Double, sideways: Double) -> Bool {
        up >= slop && up > abs(sideways)
    }

    public static func isArmed(up: Double) -> Bool {
        up >= threshold
    }

    public static func offset(up: Double) -> Double {
        guard up > threshold else { return max(up, 0) }
        return threshold + SwipeRowPhysics.rubberBand(up - threshold, dimension: softLimit, constant: friction)
    }

    // A flick counts by where it would come to rest, as a swipe on a home row does. A finger moving down at release, or
    // one that wandered sideways, never sends: a cancelled swipe sends nothing.
    public static func release(up: Double, sideways: Double, velocity: Double, choice: FollowUpChoice) -> Release {
        guard let other = choice.other, abs(sideways) < sidewaysLimit, velocity >= 0 else { return .cancel }
        return up + SwipeRowPhysics.project(velocity) >= threshold ? .send(other) : .cancel
    }
}
