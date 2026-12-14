import Testing
@testable import CometKit

struct SwipeRowPhysicsTests {
    private let open = 86.0
    private let width = 362.0

    @Test(arguments: [
        (-20.0, 0.0, SwipeRowPhysics.Rest.closed),
        (-50.0, 0.0, .open),
        (-20.0, -600.0, .open),
        (-80.0, 600.0, .closed),
        (-86.0, 0.0, .open),
        (-230.0, 0.0, .fullSwipe),
        (-230.0, -900.0, .fullSwipe),
    ])
    func `release settles by distance and velocity`(offset: Double, velocity: Double, expected: SwipeRowPhysics.Rest) {
        #expect(SwipeRowPhysics.rest(offset: offset, velocity: velocity, openWidth: open, rowWidth: width) == expected)
    }

    @Test func `a quick flick back from past the full swipe point does not close the thread`() {
        #expect(SwipeRowPhysics.rest(offset: -230, velocity: 400, openWidth: open, rowWidth: width) == .open)
        #expect(SwipeRowPhysics.rest(offset: -230, velocity: 3_000, openWidth: open, rowWidth: width) == .closed)
    }

    @Test func `the row tracks the finger until the open position, then resists`() {
        #expect(SwipeRowPhysics.trackedOffset(-40, openWidth: open, rowWidth: width) == -40)
        #expect(SwipeRowPhysics.trackedOffset(-86, openWidth: open, rowWidth: width) == -86)
        let past = SwipeRowPhysics.trackedOffset(-200, openWidth: open, rowWidth: width)
        #expect(past < -open && past > -200)
        #expect(SwipeRowPhysics.trackedOffset(-260, openWidth: open, rowWidth: width) < past)
        #expect(SwipeRowPhysics.trackedOffset(-280, openWidth: open, rowWidth: width) <= -width * SwipeRowPhysics.fullSwipeFraction)
        let right = SwipeRowPhysics.trackedOffset(40, openWidth: open, rowWidth: width)
        #expect(right > 0 && right < 40)
    }

    @Test(arguments: [1.0, 0.85])
    func `a spring starts at the release point and speed, and settles on the target`(damping: Double) {
        let spring = SwipeRowPhysics.Spring(from: -120, velocity: -500, to: -86, response: 0.35, damping: damping)
        #expect(abs(spring.value(at: 0) - -120) < 0.001)
        #expect(abs(spring.velocity(at: 0) - -500) < 0.001)
        #expect(spring.duration > 0 && spring.duration < 1.5)
        #expect(abs(spring.value(at: spring.duration) - -86) < 0.5)
        #expect(abs(spring.value(at: 3) - -86) < 0.01)
    }
}
