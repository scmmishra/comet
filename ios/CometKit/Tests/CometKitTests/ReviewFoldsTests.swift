@testable import CometKit
import Testing

struct ReviewFoldsTests {
    private let files = DemoFixture.reviewFiles(worstCase: false)

    private var long: ReviewFile { files.first { $0.startsFolded(among: files.count) }! }
    private var short: ReviewFile { files.first { !$0.startsFolded(among: files.count) }! }

    @Test func `a file is folded as it starts until the user toggles it`() {
        var folds = ReviewFolds()
        #expect(folds.isFolded(long, among: files.count))
        #expect(!folds.isFolded(short, among: files.count))
        folds.toggle(short)
        #expect(folds.isFolded(short, among: files.count))
        folds.toggle(short)
        #expect(!folds.isFolded(short, among: files.count))
    }

    @Test func `a pick opens a folded file and never folds an open one`() {
        var folds = ReviewFolds()
        let opened = folds.open(long, among: files.count)
        #expect(opened)
        #expect(!folds.isFolded(long, among: files.count))
        let again = folds.open(long, among: files.count)
        #expect(!again)
        let open = folds.open(short, among: files.count)
        #expect(!open)
        #expect(!folds.isFolded(short, among: files.count))
    }

    @Test func `a pick leaves the other files as they are`() {
        var folds = ReviewFolds()
        folds.toggle(short)
        _ = folds.open(long, among: files.count)
        #expect(folds.isFolded(short, among: files.count))
    }
}
