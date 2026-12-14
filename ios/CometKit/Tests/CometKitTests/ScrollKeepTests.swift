import Foundation
import Testing
@testable import CometKit

struct ScrollKeepTests {
    private typealias Line = ScrollKeep.Line

    @Test func `the held line is the first one that starts on screen, else the one over the top`() {
        let lines = ["a": Line(top: -40, height: 80), "b": Line(top: 40, height: 30), "c": Line(top: 300, height: 30)]
        #expect(ScrollKeep.anchor(lines, pinned: false, scrolling: false)?.id == "b")
        #expect(ScrollKeep.anchor(["a": Line(top: -400, height: 300), "b": Line(top: -20, height: 900)], pinned: false, scrolling: false)?.id == "b")
        #expect(ScrollKeep.anchor([:], pinned: false, scrolling: false) == nil)
    }

    @Test func `at the end the thread follows its end, and under the finger nothing is held`() {
        let lines = ["b": Line(top: 40, height: 30)]
        #expect(ScrollKeep.anchor(lines, pinned: true, scrolling: false) == nil)
        #expect(ScrollKeep.anchor(lines, pinned: false, scrolling: true) == nil)
    }

    @Test(arguments: [
        (Line(top: 40, height: 30), CGFloat(700)),
        (Line(top: -120, height: 1_400), CGFloat(700)),
        (Line(top: 0, height: 60), CGFloat(700)),
    ])
    func `the unit point puts the line's top back where it was`(line: ScrollKeep.Line, height: CGFloat) {
        let y = ScrollKeep.unitY(for: line, in: height)
        #expect(abs(y * (height - line.height) - line.top) < 0.001)
    }
}
