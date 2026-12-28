import Testing
@testable import CometKit

struct FileFinderTests {
    @Test func `the arrows move through the files and wrap, and new words start at the first one`() {
        var finder = FileFinder()
        #expect(finder.selectedRow(among: 3) == 0)
        finder.move(by: -1, among: 3)
        #expect(finder.selectedRow(among: 3) == 2)
        #expect(finder.selectedRow(among: 2) == 1, "a shorter list keeps the selection in it")
        finder.move(by: 1, among: 3)
        #expect(finder.selectedRow(among: 3) == 0)
        finder.move(by: 1, among: 3)
        finder.query = "ta"
        #expect(finder.selectedRow(among: 3) == 0)
        finder.move(by: 1, among: 0)
        #expect(finder.selectedRow(among: 0) == 0)
    }
}
