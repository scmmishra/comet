import Foundation

// The slide that approves a request. Distances are in points from the knob's rest, and velocities in points per second,
// both positive toward the end of the track.
public enum ApproveSlide {
    // Only a knob let go this near the end approves. A flick that would carry it there does not, since an approval
    // must be meant.
    static let approvesAt = 0.85
    // How long the knob takes to return. Critically damped, so it settles with no bounce.
    public static let homeDuration = 0.3
    static let arrowFades = 40.0

    public static func place(from start: Double, moved: Double, travel: Double) -> Double {
        min(max(start + moved, 0), max(travel, 0))
    }

    public static func isArmed(_ place: Double, travel: Double) -> Bool {
        travel > 0 && place >= travel * approvesAt
    }

    // The arrow points the way until the finger has taken it.
    public static func arrowOpacity(_ place: Double) -> Double {
        max(0, 1 - place / arrowFades)
    }

    // The finger's speed as SwiftUI's spring takes it: a share of the distance left to cover, positive toward the rest.
    // Limited so the knob never leaves the track on its way back.
    public static func homeVelocity(from place: Double, velocity: Double, travel: Double) -> Double {
        guard place > 0 else { return 0 }
        let stiffness = 2 * Double.pi / homeDuration
        let kept = min(max(velocity, -place * stiffness), max(travel - place, 0) * stiffness)
        return -kept / place
    }
}
