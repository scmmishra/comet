import CoreGraphics
import Testing
@testable import CometKit

struct ArgumentHintTests {
    @Test func `a short hint takes its own width`() {
        #expect(ArgumentHint.width(fitting: 60, caretX: 80, lineEnd: 300) == 60)
    }

    @Test func `a long hint stops at the end of the caret's line`() {
        #expect(ArgumentHint.width(fitting: 400, caretX: 80, lineEnd: 300) == 220)
    }

    @Test func `a hint with too little room hides`() {
        #expect(ArgumentHint.width(fitting: 400, caretX: 300 - ArgumentHint.minWidth + 1, lineEnd: 300) == nil)
        #expect(ArgumentHint.width(fitting: 400, caretX: 300 - ArgumentHint.minWidth, lineEnd: 300) == ArgumentHint.minWidth)
    }
}
