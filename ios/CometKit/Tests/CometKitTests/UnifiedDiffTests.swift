import Foundation
import Testing
@testable import CometKit

struct UnifiedDiffTests {
    private func numbered(_ file: PatchFile) -> [String] {
        file.hunks.flatMap(\.lines).map { line in
            let mark = switch line.kind {
            case .add: "+"
            case .del: "-"
            case .same: " "
            }
            return "\(line.old.map(String.init) ?? "_") \(line.new.map(String.init) ?? "_") \(mark)\(line.text)"
        }
    }

    @Test func `hunks number their lines from the hunk header, on each side`() throws {
        let files = UnifiedDiff.parse("""
        diff --git a/src/app.ts b/src/app.ts
        index 1111111..2222222 100644
        --- a/src/app.ts
        +++ b/src/app.ts
        @@ -10,4 +10,5 @@ function main() {
         one
        -two
        +deux
        +zwei
         three
         four
        @@ -40,2 +41,1 @@
         forty
        -forty-one

        """)
        let file = try #require(files.first)
        #expect(files.count == 1)
        #expect(file.status == .modified)
        #expect(file.newPath == "src/app.ts")
        #expect(file.hunks.map(\.newStart) == [10, 41])
        #expect(numbered(file) == [
            "10 10  one", "11 _ -two", "_ 11 +deux", "_ 12 +zwei", "12 13  three", "13 14  four",
            "40 41  forty", "41 _ -forty-one",
        ])
        #expect(file.hunks[0].lines[1].number == 11)
        #expect(file.hunks[0].lines[2].number == 11)
    }

    @Test func `a rename keeps both paths, and a deleted file has no new path`() throws {
        let files = UnifiedDiff.parse("""
        diff --git a/old/name.swift b/new/name.swift
        similarity index 90%
        rename from old/name.swift
        rename to new/name.swift
        --- a/old/name.swift
        +++ b/new/name.swift
        @@ -1 +1 @@
        -let a = 1
        +let a = 2
        diff --git a/gone.txt b/gone.txt
        deleted file mode 100644
        --- a/gone.txt
        +++ /dev/null
        @@ -1,2 +0,0 @@
        -first
        -second

        """)
        #expect(files.count == 2)
        #expect(files[0].status == .renamed)
        #expect((files[0].oldPath, files[0].newPath) == ("old/name.swift", "new/name.swift"))
        #expect(numbered(files[0]) == ["1 _ -let a = 1", "_ 1 +let a = 2"])
        #expect(files[1].status == .deleted)
        #expect(files[1].newPath == nil)
        #expect(numbered(files[1]) == ["1 _ -first", "2 _ -second"])
    }

    @Test func `an added file starts at line one`() throws {
        let file = try #require(UnifiedDiff.parse("""
        diff --git a/new.md b/new.md
        new file mode 100644
        --- /dev/null
        +++ b/new.md
        @@ -0,0 +1,2 @@
        +# Title
        +Body

        """).first)
        #expect(file.status == .added)
        #expect(file.oldPath == nil)
        #expect(numbered(file) == ["_ 1 +# Title", "_ 2 +Body"])
    }

    @Test func `a binary file, an empty patch and a mode change have no lines`() throws {
        let binary = try #require(UnifiedDiff.parse("""
        diff --git a/logo.png b/logo.png
        index 1111111..2222222 100644
        Binary files a/logo.png and b/logo.png differ

        """).first)
        #expect(binary.binary)
        #expect(binary.hunks.isEmpty)
        #expect(UnifiedDiff.parse("").isEmpty)
        let mode = try #require(UnifiedDiff.parse("diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n").first)
        #expect(mode.hunks.isEmpty)
        #expect(mode.status == .modified)
    }

    @Test func `the no-newline marker is skipped, and a line ending in CR loses it`() throws {
        let file = try #require(UnifiedDiff.parse("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\r\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n").first)
        #expect(numbered(file) == ["1 _ -old", "_ 1 +new"])
    }

    @Test func `a patch cut in the middle of a hunk keeps the lines it has`() throws {
        let file = try #require(UnifiedDiff.parse("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,40 +1,40 @@\n same\n-gone\n+here").first)
        #expect(numbered(file) == ["1 1  same", "2 _ -gone", "_ 2 +here"])
    }

    @Test func `a quoted path with octal escapes reads as UTF-8`() throws {
        let file = try #require(UnifiedDiff.parse("""
        diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"
        --- "a/caf\\303\\251.txt"
        +++ "b/caf\\303\\251.txt"
        @@ -1 +1 @@
        -a
        +b

        """).first)
        #expect(file.newPath == "café.txt")
    }

    @Test func `a review file takes its counts from the core and folds when long or among many`() {
        let lines = (1...400).map { "+line \($0)" }.joined(separator: "\n")
        let long = ReviewFile(FileChange(path: "a/b/big.lock", status: "added", additions: 9_000, deletions: 0, patch: "--- /dev/null\n+++ b/a/b/big.lock\n@@ -0,0 +1,400 @@\n\(lines)\n"))
        #expect(long.additions == 9_000)
        #expect(long.lineCount == 400)
        #expect((long.name, long.folder) == ("big.lock", "a/b"))
        #expect(long.startsFolded(among: 1))
        let short = ReviewFile(FileChange(path: "a.txt", status: "modified", additions: 1, deletions: 0, patch: "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n a\n+b\n"))
        #expect(!short.startsFolded(among: 8))
        #expect(short.startsFolded(among: 9))
    }

    @Test func `a renamed review file names the path it came from`() {
        let file = ReviewFile(FileChange(path: "new.txt", status: "renamed", additions: 0, deletions: 0, patch: "diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n"))
        #expect(file.oldPath == "old.txt")
        #expect(file.hunks.isEmpty)
    }
}
