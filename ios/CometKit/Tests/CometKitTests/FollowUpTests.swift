import Foundation
import Testing
@testable import CometKit

struct FollowUpTests {
    private func choice(_ c: FollowUpChoice) -> (FollowUp, FollowUp?) { (c.main, c.other) }

    @Test func `the other choice is the one the user did not pick, except for a slash command or an agent that cannot steer`() {
        #expect(choice(FollowUpChoice(text: "Also check light mode", preferred: .steer, agentSteers: true)) == (.steer, .queue))
        #expect(choice(FollowUpChoice(text: "Also check light mode", preferred: .queue, agentSteers: true)) == (.queue, .steer))
        #expect(choice(FollowUpChoice(text: "  /compact", preferred: .steer, agentSteers: true)) == (.queue, nil as FollowUp?))
        #expect(FollowUpChoice(text: "/review the diff", preferred: .steer, agentSteers: true).other == nil)
        #expect(FollowUpChoice(text: "check with /review", preferred: .steer, agentSteers: true).other == .queue, "only a leading command is a slash command")
        #expect(FollowUpChoice(text: "/usr/bin is empty", preferred: .steer, agentSteers: true).other == .queue, "a path is not a command")
        #expect(choice(FollowUpChoice(text: "Hi", preferred: .steer, agentSteers: false)) == (.queue, nil as FollowUp?))
    }

    @Test func `a swipe starts only upward and past the slop`() {
        #expect(!SendSwipe.begins(up: 6, sideways: 0))
        #expect(SendSwipe.begins(up: 12, sideways: 4))
        #expect(!SendSwipe.begins(up: 12, sideways: 14), "more sideways than up")
        #expect(!SendSwipe.begins(up: -20, sideways: 0), "down does nothing")
    }

    @Test func `the button follows the finger, then a third of it, to a soft limit`() {
        #expect(SendSwipe.offset(up: 30) == 30)
        #expect(SendSwipe.offset(up: -10) == 0)
        let past = SendSwipe.offset(up: SendSwipe.threshold + 3)
        #expect(abs(past - (SendSwipe.threshold + 1)) < 0.2)
        #expect(SendSwipe.offset(up: 2_000) < SendSwipe.threshold + SendSwipe.softLimit)
    }

    private let steerFirst = FollowUpChoice(text: "Hi", preferred: .steer, agentSteers: true)

    @Test func `release past the threshold sends the other choice`() {
        #expect(SendSwipe.release(up: 50, sideways: 0, velocity: 0, choice: steerFirst) == .send(.queue))
    }

    @Test func `a flick short of the threshold sends when it would travel past it`() {
        #expect(SendSwipe.release(up: 20, sideways: 0, velocity: 400, choice: steerFirst) == .send(.queue))
        #expect(SendSwipe.release(up: 20, sideways: 0, velocity: 50, choice: steerFirst) == .cancel)
    }

    @Test func `a finger moving down at release never sends, even past the threshold`() {
        #expect(SendSwipe.release(up: 60, sideways: 0, velocity: -40, choice: steerFirst) == .cancel)
    }

    @Test func `a cancelled swipe sends nothing`() {
        #expect(SendSwipe.release(up: 20, sideways: 0, velocity: 0, choice: steerFirst) == .cancel)
        #expect(SendSwipe.release(up: 60, sideways: 80, velocity: 0, choice: steerFirst) == .cancel, "wandered sideways")
        #expect(SendSwipe.release(up: 60, sideways: 0, velocity: 0, choice: FollowUpChoice(text: "/compact", preferred: .steer, agentSteers: true)) == .cancel)
    }
}
