import Foundation
import Testing
@testable import CometKit

// The numbers are what an iPhone 17 reports for a thread 55,419 pt tall, under a 118 pt header.
struct ThreadViewportTests {
    private static let content: CGFloat = 55_419

    @Test func `a thread scrolled to its end is at its end, with the keyboard closed or open`() {
        let closed = ThreadViewport(content: Self.content, offset: 54_674, topInset: 118, height: 626)
        let open = ThreadViewport(content: Self.content, offset: 55_027, topInset: 118, height: 273)
        for viewport in [closed, open] {
            #expect(abs(viewport.below) <= 1)
            #expect(viewport.atEnd(slack: 48))
            #expect(!viewport.far(screens: 2))
        }
    }

    @Test func `a thread held in place while the keyboard opens is away from its end, and not far from it`() {
        let viewport = ThreadViewport(content: Self.content, offset: 54_674, topInset: 118, height: 273)
        #expect(viewport.below == 354)
        #expect(!viewport.atEnd(slack: 48))
        #expect(!viewport.far(screens: 2))
    }

    @Test func `the thread is far from its end past two screens of it`() {
        #expect(!ThreadViewport(content: Self.content, offset: 53_423, topInset: 118, height: 626).far(screens: 2))
        #expect(ThreadViewport(content: Self.content, offset: 53_421, topInset: 118, height: 626).far(screens: 2))
    }

    @Test func `the slack counts a thread just short of its end as at its end`() {
        #expect(ThreadViewport(content: Self.content, offset: 54_627, topInset: 118, height: 626).atEnd(slack: 48))
        #expect(!ThreadViewport(content: Self.content, offset: 54_626, topInset: 118, height: 626).atEnd(slack: 48))
    }

    @Test func `a scroll goes past an end of the thread, and a thread that fits stays at its top`() {
        func past(_ offset: CGFloat, content: CGFloat = Self.content) -> ThreadViewport.End? {
            ThreadViewport(content: content, offset: offset, topInset: 118, height: 626).past
        }
        #expect(past(-118) == nil)
        #expect(past(-118.5) == nil, "a rounding is no scroll")
        #expect(past(-200) == .top)
        #expect(past(2_000) == nil)
        #expect(past(54_675) == nil)
        #expect(past(54_800) == .bottom)
        #expect(past(-118, content: 300) == nil)
        #expect(past(-200, content: 300) == .top)
        #expect(past(0, content: 300) == .top)
    }
}
