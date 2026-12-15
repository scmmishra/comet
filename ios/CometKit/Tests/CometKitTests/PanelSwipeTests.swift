import CometKit
import Testing

struct PanelSwipeTests {
    @Test(arguments: [
        (100.0, 0.0, PanelSwipe.Release.stay),
        (170.0, 0.0, .close),
        (60.0, 1_200.0, .close),
        (200.0, -900.0, .stay),
        (0.0, 0.0, .stay),
    ])
    func `release goes by the projected end of the drag`(offset: Double, velocity: Double, expected: PanelSwipe.Release) {
        #expect(PanelSwipe.release(offset: offset, velocity: velocity, width: 320) == expected)
    }

    @Test func `the panel follows the finger to the right and resists to the left`() {
        var swipe = PanelSwipe()
        swipe.width = 320
        swipe.begin(at: 0)
        swipe.move(80)
        #expect(swipe.offset(at: 0) == 80)
        swipe.move(-80)
        let left = swipe.offset(at: 0)
        #expect(left < 0 && left > -80)
    }

    @Test func `a swipe that closes springs off and reports the close once it ends`() throws {
        var swipe = PanelSwipe()
        swipe.width = 320
        swipe.begin(at: 0)
        let release = swipe.end(200, velocity: 400, at: 1, reduceMotion: false)
        #expect(release == .close)
        let settle = try #require(swipe.settle)
        #expect(settle.spring.to == 320 && settle.spring.velocity == 400)
        let closes = swipe.finish(settle)
        #expect(closes)
        #expect(swipe.offset(at: 5) == 320)
    }

    @Test func `a caught settle starts from where the panel is and never closes`() throws {
        var swipe = PanelSwipe()
        swipe.width = 320
        swipe.begin(at: 0)
        _ = swipe.end(200, velocity: 0, at: 0, reduceMotion: false)
        let settle = try #require(swipe.settle)
        let caughtAt = swipe.offset(at: 0.05)
        #expect(swipe.canBegin(-5, at: 0.05))
        swipe.begin(at: 0.05)
        swipe.move(0)
        #expect(swipe.offset(at: 0.05) == caughtAt)
        let closes = swipe.finish(settle)
        #expect(!closes)
    }

    @Test func `what moves with the panel takes the finger's speed, never backwards and never past the cap`() {
        #expect(PanelSwipe.followVelocity(680, over: 340) == 2)
        #expect(PanelSwipe.followVelocity(-500, over: 340) == 0)
        #expect(PanelSwipe.followVelocity(90_000, over: 340) == 2 * .pi / PanelSwipe.response)
        #expect(PanelSwipe.followVelocity(500, over: 0) == 0)
    }

    @Test func `a drag to the left of the panel's place does not begin`() {
        let swipe = PanelSwipe()
        #expect(!swipe.canBegin(-10, at: 0))
        #expect(swipe.canBegin(10, at: 0))
    }

    @Test func `with reduce motion the panel holds where it was let go`() {
        var swipe = PanelSwipe()
        swipe.width = 320
        swipe.begin(at: 0)
        let first = swipe.end(250, velocity: 0, at: 0, reduceMotion: true)
        #expect(first == .close)
        #expect(swipe.settle == nil && swipe.offset(at: 1) == 250)
        swipe.begin(at: 1)
        let second = swipe.end(-200, velocity: 0, at: 1, reduceMotion: true)
        #expect(second == .stay)
        #expect(swipe.offset(at: 2) == 0)
    }
}
