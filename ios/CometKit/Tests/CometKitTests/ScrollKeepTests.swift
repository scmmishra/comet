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

    @Test func `older lines arriving above hold the reader's line where it was`() {
        let lines = ["b": Line(top: -40, height: 80), "c": Line(top: 40, height: 30)]
        let hold = ScrollKeep.hold(before: ["b", "c", "d"], after: ["a", "b", "c", "d"], onScreen: lines, pinned: false, scrolling: false)
        #expect(hold?.id == "c")
        #expect(hold?.line == Line(top: 40, height: 30))
    }

    @Test func `when the reader's line folds away, the next line on screen that stays is held`() {
        let lines = ["step": Line(top: 20, height: 30), "note": Line(top: 60, height: 90), "answer": Line(top: 160, height: 400)]
        let hold = ScrollKeep.hold(before: ["u", "step", "note", "answer"], after: ["u", "fold", "answer"], onScreen: lines, pinned: false, scrolling: false)
        #expect(hold?.id == "answer")
        #expect(hold?.line == Line(top: 160, height: 400))
    }

    @Test func `when every line on screen folds away, the next line of the thread takes the reader's place`() {
        let lines = ["step": Line(top: 20, height: 30), "note": Line(top: 60, height: 900)]
        let before = ["u", "step", "note", "more", "answer"]
        let hold = ScrollKeep.hold(before: before, after: ["u", "fold", "answer"], onScreen: lines, pinned: false, scrolling: false)
        #expect(hold?.id == "answer")
        #expect(hold?.line == Line(top: 20, height: 0))
        let last = ScrollKeep.hold(before: ["u", "step", "note"], after: ["u", "fold"], onScreen: lines, pinned: false, scrolling: false)
        #expect(last?.id == "u", "with nothing left after it, the line before it")
    }

    @Test func `lines added at the end, the same lines, the end rule and a finger hold nothing`() {
        let lines = ["b": Line(top: 40, height: 30)]
        #expect(ScrollKeep.hold(before: ["a", "b"], after: ["a", "b", "c"], onScreen: lines, pinned: false, scrolling: false) == nil)
        #expect(ScrollKeep.hold(before: ["a", "b"], after: ["a", "b"], onScreen: lines, pinned: false, scrolling: false) == nil)
        #expect(ScrollKeep.hold(before: ["b"], after: ["a", "b"], onScreen: lines, pinned: true, scrolling: false) == nil)
        #expect(ScrollKeep.hold(before: ["b"], after: ["a", "b"], onScreen: lines, pinned: false, scrolling: true) == nil)
        #expect(ScrollKeep.hold(before: ["b"], after: ["a", "b"], onScreen: [:], pinned: false, scrolling: false) == nil)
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
