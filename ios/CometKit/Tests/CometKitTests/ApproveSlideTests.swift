import Foundation
import Testing
@testable import CometKit

struct ApproveSlideTests {
    private let travel = 300.0

    @Test func `the knob follows the finger and stays on the track`() {
        #expect(ApproveSlide.place(from: 0, moved: 120, travel: travel) == 120)
        #expect(ApproveSlide.place(from: 40, moved: 20, travel: travel) == 60, "caught on its way back")
        #expect(ApproveSlide.place(from: 0, moved: -30, travel: travel) == 0)
        #expect(ApproveSlide.place(from: 0, moved: 900, travel: travel) == travel)
        #expect(ApproveSlide.place(from: 0, moved: 50, travel: -8) == 0, "a track not measured yet")
    }

    @Test func `only a knob near the end approves`() {
        #expect(!ApproveSlide.isArmed(254, travel: travel))
        #expect(ApproveSlide.isArmed(255, travel: travel))
        #expect(!ApproveSlide.isArmed(0, travel: 0), "a track not measured yet")
    }

    @Test func `the arrow is gone once the finger has the knob`() {
        #expect(ApproveSlide.arrowOpacity(0) == 1)
        #expect(ApproveSlide.arrowOpacity(20) == 0.5)
        #expect(ApproveSlide.arrowOpacity(200) == 0)
    }

    @Test(arguments: [-4000.0, -300, 0, 300, 4000], [5.0, 120, 250]) func `the knob keeps the finger's speed on its way back and never leaves the track`(velocity: Double, place: Double) {
        let relative = ApproveSlide.homeVelocity(from: place, velocity: velocity, travel: travel)
        #expect(relative * velocity <= 0, "the same way as the finger")
        // A critically damped spring from `place` to 0.
        let w = 2 * Double.pi / ApproveSlide.homeDuration, v = -relative * place
        let path = stride(from: 0.0, through: 1, by: 0.002).map { t in (place + (v + w * place) * t) * exp(-w * t) }
        #expect(path.allSatisfy { $0 > -0.01 && $0 < travel + 0.01 })
        #expect(abs(path.last!) < 0.1)
    }

    @Test func `a slow finger's speed is kept whole`() {
        #expect(ApproveSlide.homeVelocity(from: 100, velocity: 200, travel: travel) == -2)
        #expect(ApproveSlide.homeVelocity(from: 0, velocity: 200, travel: travel) == 0)
    }
}
