import Foundation
import Testing
@testable import CometKit

struct ComposerTests {
    @Test func `finds the trigger the caret is in, as the Mac app does`() {
        let trigger = { (text: String) in ComposerDraft.trigger(in: text, caret: text.utf16.count) }
        #expect(trigger("/com") == ComposerTrigger(kind: .command, start: 0, query: "com"))
        #expect(trigger("/compact now") == nil)
        #expect(trigger("fix it with /rev") == ComposerTrigger(kind: .command, start: 12, query: "rev"))
        #expect(trigger("open /usr/bin") == nil, "a path is not a command")
        #expect(trigger("and/or") == nil, "a / inside a word is not a command")
        #expect(trigger("look at @src/ma") == ComposerTrigger(kind: .file, start: 8, query: "src/ma"))
        #expect(trigger("mail me@home") == nil, "an @ inside a word is not a mention")
        #expect(trigger("see @main.rs now") == nil, "a space ends a mention")
        #expect(trigger("👋 @ta") == ComposerTrigger(kind: .file, start: 3, query: "ta"), "offsets count UTF-16 units")
    }

    @Test func `a skill lists after any space, and Comet's own commands only at the start`() {
        let later = ComposerDraft(text: "check this with /").trigger
        #expect(later == ComposerTrigger(kind: .command, start: 16, query: ""))
        #expect(later?.startsMessage == false)
        #expect(ComposerDraft(text: "/rev").trigger?.startsMessage == true)
        #expect(ComposerDraft(text: "see https://example.com/a").trigger == nil, "a / in a link opens nothing")
    }

    @Test func `a skill picked later in the message goes in place, as on the Mac`() {
        let skills = [Skill(name: "review", description: "Reviews a diff", argumentHint: "[target]", group: "User")]
        var draft = ComposerDraft(text: "check this with /")
        draft.complete(with: "/review")
        #expect(draft.text == "check this with /review ")
        #expect(draft.tokenRanges == [NSRange(location: 16, length: 7)])
        #expect(draft.pickedSkill(in: skills)?.argumentHint == "[target]")
        draft.replace(NSRange(location: 24, length: 0), with: "main")
        #expect(draft.pickedSkill(in: skills) == nil)
    }

    @Test func `a picked file goes in as the Mac inserts it, with one space`() {
        var draft = ComposerDraft(text: "see @ma please", caret: 7)
        draft.complete(with: ComposerDraft.mention("src/main.rs"))
        #expect(draft.text == "see @src/main.rs please")
        #expect(draft.caret == 17)
        #expect(draft.tokenRanges == [NSRange(location: 4, length: 12)])
        #expect(draft.trigger == nil)

        var spaced = ComposerDraft(text: "@my")
        spaced.complete(with: ComposerDraft.mention("my notes.txt"))
        #expect(spaced.text == "@\"my notes.txt\" ")
        #expect(spaced.tokenRanges == [NSRange(location: 0, length: 15)])
    }

    @Test func `a picked skill is a command, and it shows with its hint until something follows`() {
        let skills = [Skill(name: "code-review", description: "Review the diff", argumentHint: "[target]", group: "User")]
        var draft = ComposerDraft(text: "/co")
        draft.complete(with: "/code-review")
        #expect(draft.text == "/code-review ")
        #expect(draft.pickedSkill(in: skills)?.argumentHint == "[target]")
        #expect(draft.tokenRanges == [NSRange(location: 0, length: 12)])
        draft.replace(NSRange(location: 13, length: 0), with: "main")
        #expect(draft.pickedSkill(in: skills) == nil)
    }

    @Test func `backspace takes a picked token as one piece, and a typed one a letter at a time`() {
        var draft = ComposerDraft(text: "see @a")
        draft.complete(with: "@app.rs")
        draft.replace(NSRange(location: 11, length: 1), with: "")
        #expect(draft.text == "see @app.rs")
        #expect(draft.trigger == nil, "the caret at a picked token opens no list")
        draft.replace(NSRange(location: 10, length: 1), with: "")
        #expect(draft.text == "see ")

        var typed = ComposerDraft(text: "see @app.rs")
        typed.replace(NSRange(location: 10, length: 1), with: "")
        #expect(typed.text == "see @app.r")
    }

    @Test func `the + menu starts a mention or a command at the caret`() {
        var mention = ComposerDraft(text: "see")
        mention.startMention()
        #expect(mention.text == "see @")
        #expect(mention.trigger == ComposerTrigger(kind: .file, start: 4, query: ""))

        var command = ComposerDraft(text: "review the diff", caret: 6)
        command.startCommand()
        #expect(command.text == "review / the diff")
        #expect(command.trigger == ComposerTrigger(kind: .command, start: 7, query: ""))

        var empty = ComposerDraft()
        empty.startCommand()
        #expect(empty.text == "/")
        #expect(empty.trigger?.startsMessage == true)
    }

    @Test func `a sent message marks its mentions, its leading command and known skills`() {
        let text = "/review @src/a.rs and @\"my notes.txt\", then /humanizer it, not me@home or /tmp"
        let marked = ComposerDraft.marks(in: text, skills: ["humanizer"]).map { (text as NSString).substring(with: $0) }
        #expect(marked == ["/review", "@src/a.rs", "@\"my notes.txt\"", "/humanizer"])
    }

    @Test func `commands list Comet's own first, then skills grouped in the core's order`() {
        let skills = [
            Skill(name: "compact", description: "Free up context", builtin: true, group: "Claude Code"),
            Skill(name: "humanizer", description: "Rewrite text", group: "User"),
            Skill(name: "file-pr", description: "File a pull request", ownProject: true, group: "project"),
            Skill(name: "model", description: "Claude Code's own", builtin: true, group: "Claude Code"),
        ]
        let sections = CommandList.sections(commands: CometCommand.allCases, skills: skills, query: "", projectName: "desk")
        #expect(sections.map(\.title) == ["Comet", "Claude Code", "User", "desk"])
        #expect(sections[0].commands == [.comet(.model), .comet(.clear)], "Comet's /model hides the agent's")

        let ranked = CommandList.sections(commands: CometCommand.allCases, skills: skills, query: "pr", projectName: "desk")
        #expect(ranked.map(\.title) == [""])
        #expect(ranked[0].commands.map(\.name) == ["file-pr"])
        #expect(CommandList.sections(commands: CometCommand.allCases, skills: skills, query: "rewrite", projectName: "desk")[0].commands.map(\.name) == ["humanizer"], "a description matches last")
        #expect(CommandList.sections(commands: CometCommand.allCases, skills: skills, query: "zebra", projectName: "desk").isEmpty)
    }

    @Test func `a question is answered by its id or its text, and several picks join`() {
        let questions = [
            Question(header: "Branch", question: "Which branch?", options: [QuestionOption(label: "main"), QuestionOption(label: "new")], multiSelect: false),
            Question(id: "q2", header: "Checks", question: "Which checks?", options: [QuestionOption(label: "Unit"), QuestionOption(label: "Lint")], multiSelect: true),
        ]
        var draft = QuestionDraft()
        #expect(draft.advance(questions) == nil, "nothing picked")
        draft.pick(questions[0], "main")
        draft.pick(questions[0], "new")
        #expect(draft.advance(questions) == .next)
        draft.pick(questions[1], "Unit")
        draft.pick(questions[1], "Lint")
        draft.pick(questions[1], "Unit")
        draft.pick(questions[1], "Unit")
        #expect(draft.advance(questions) == .answers(["Which branch?": "new", "q2": "Lint, Unit"]))
    }

    @Test func `typed question text overrides picks, clears on pick, handles empty options, and survives navigation`() {
        let q = Question(header: "H", question: "Which?", options: [QuestionOption(label: "A"), QuestionOption(label: "B")], multiSelect: false)
        var draft = QuestionDraft()
        draft.pick(q, "A")
        #expect(draft.answer(of: q) == "A")
        #expect(draft.isPicked(q, "A") && !draft.isPicked(q, "B"))

        draft.setCustomText("   ", for: q)
        #expect(draft.answer(of: q) == "A")
        #expect(draft.isPicked(q, "A"))

        draft.setCustomText("  my own  ", for: q)
        #expect(draft.answer(of: q) == "my own")
        #expect(!draft.isPicked(q, "A"))

        draft.pick(q, "B")
        #expect(draft.customText(for: q).isEmpty)
        #expect(draft.answer(of: q) == "B")
        #expect(draft.isPicked(q, "B"))

        let open = [
            Question(id: "a", header: "One", question: "Why?", options: [], multiSelect: false),
            Question(id: "b", header: "Two", question: "Why?", options: [QuestionOption(label: "Yes")], multiSelect: false),
        ]
        var multi = QuestionDraft()
        multi.setCustomText("  ", for: open[0])
        #expect(multi.advance(open) == nil)
        multi.setCustomText("first custom", for: open[0])
        #expect(multi.advance(open) == .next)
        #expect(multi.customText(for: open[1]).isEmpty)
        multi.setCustomText("second custom", for: open[1])
        multi.back()
        #expect(multi.customText(for: open[0]) == "first custom")
        #expect(multi.advance(open) == .next)
        #expect(multi.customText(for: open[1]) == "second custom")
        #expect(multi.advance(open) == .answers(["a": "first custom", "b": "second custom"]))

        let m = Question(id: "m", header: "Multi", question: "Pick?", options: [QuestionOption(label: "A"), QuestionOption(label: "B")], multiSelect: true)
        var md = QuestionDraft()
        md.pick(m, "A")
        md.setCustomText("custom", for: m)
        #expect(!md.isPicked(m, "A"))
        md.pick(m, "B")
        #expect(md.answer(of: m) == "B")
        #expect(md.isPicked(m, "B") && !md.isPicked(m, "A"))
        md.setCustomText("other", for: m)
        md.pick(m, "B")
        #expect(md.answer(of: m) == "B")
        #expect(md.isPicked(m, "B"))
    }

    @Test(arguments: [
        ("ios/CometApp/Views/TabsHomeView.swift", "swift"),
        ("core/src/desktop/tabs.test.ts", "test-ts"),
        ("core/src/desktop/tabs.ts", "typescript"),
        ("native/Cargo.toml", "rust"),
        ("README.md", "markdown"),
        ("docs/notes.md", "markdown"),
        ("Dockerfile", "docker"),
        ("LICENSE", "certificate"),
        ("a/b/unknown.zzz", "document"),
    ])
    func `a file takes the icon the Mac app gives it`(path: String, icon: String) {
        #expect(FileIcon.name(for: path) == icon)
    }

    @Test func `every icon the mapping returns is in the app's asset catalog`() throws {
        let catalog = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../CometApp/Assets.xcassets/FileTypes").standardized
        let names = Set(FileIcon.byFileName.values).union(FileIcon.byExtension.values).union([FileIcon.fallback])
        let missing = names.filter { !FileManager.default.fileExists(atPath: catalog.appending(path: "\($0).imageset/\($0).svg").path) }
        #expect(missing.isEmpty)
        let bundled = try FileManager.default.contentsOfDirectory(atPath: catalog.path).filter { $0.hasSuffix(".imageset") }
        #expect(bundled.count == names.count, "the catalog holds no icon the mapping cannot return")
    }

    @Test func `prepend and append preserve existing text, caret, and images`() {
        let first = ImageAttachment(mediaType: "image/png", data: "YQ==")
        let second = ImageAttachment(mediaType: "image/png", data: "Yg==")
        var draft = ComposerDraft()
        draft.prepend(text: "Restored", images: [first])
        #expect(draft.text == "Restored")
        #expect(draft.caret == 8)
        #expect(draft.images.map(\.attachment) == [first])

        draft.caret = 3
        draft.prepend(text: "Earlier", images: [second])
        #expect(draft.text == "Earlier\n\nRestored")
        #expect(draft.caret == 12)
        #expect(draft.images.map(\.attachment) == [second, first])

        draft.append(text: "Later", images: [first])
        #expect(draft.text == "Earlier\n\nRestored\n\nLater")
        #expect(draft.caret == draft.text.utf16.count)
        #expect(draft.images.map(\.attachment) == [second, first, first])
    }

    @Test func `removePrepended clears a draft that holds only the restored text`() {
        for text in ["see @a.swift", "  see @a.swift \n"] {
            var draft = ComposerDraft()
            draft.prepend(text: text, images: [])
            #expect(draft.picked == ["@a.swift"])
            draft.removePrepended(text: text, images: [])
            #expect(draft == ComposerDraft())
        }
    }

    @Test func `removePrepended keeps what follows the restored text, and the caret in it`() {
        var draft = ComposerDraft(text: "Later", caret: 2)
        draft.prepend(text: "Ship 👋", images: [])
        draft.removePrepended(text: "Ship 👋", images: [])
        #expect(draft.text == "Later")
        #expect(draft.caret == 2)

        draft.prepend(text: "Ship 👋", images: [])
        draft.caret = 1
        draft.removePrepended(text: "Ship 👋", images: [])
        #expect(draft.caret == 0, "a caret in the removed text goes to the start")
    }

    @Test func `removePrepended leaves edited text alone`() {
        var draft = ComposerDraft(text: "Ship it now", caret: 4)
        draft.removePrepended(text: "Ship it", images: [])
        #expect(draft == ComposerDraft(text: "Ship it now", caret: 4))
    }

    @Test func `removePrepended takes one image for each restored one`() {
        let first = DraftImage(attachment: ImageAttachment(mediaType: "image/png", data: "YQ=="))
        let second = DraftImage(attachment: ImageAttachment(mediaType: "image/png", data: "Yg=="))
        let again = DraftImage(attachment: first.attachment)
        var draft = ComposerDraft(images: [first, second, again])
        draft.removePrepended(text: "", images: [first.attachment])
        #expect(draft.images == [second, again])
    }

    @Test(arguments: [false, true])
    func `restored text gets its mentions and known skills back`(appending: Bool) {
        var draft = ComposerDraft()
        let text = "look at @src/main.rs in /tmp with /review"
        if appending {
            draft.append(text: text, images: [], skills: ["review"])
        } else {
            draft.prepend(text: text, images: [], skills: ["review"])
        }
        #expect(draft.tokenRanges == [NSRange(location: 8, length: 12), NSRange(location: 34, length: 7)], "/tmp is a path")
        #expect(draft.trigger == nil, "the caret ends on a picked skill")

        draft.replace(NSRange(location: 40, length: 1), with: "")
        #expect(draft.text == "look at @src/main.rs in /tmp with ", "a backspace takes the whole skill")
        draft.replace(NSRange(location: 19, length: 1), with: "")
        #expect(draft.text == "look at  in /tmp with ", "and the whole mention")
    }

    @Test func `text restored after a draft keeps its tokens, and its last mention opens no list`() {
        var draft = ComposerDraft(text: "First")
        draft.append(text: "see @a.swift", images: [])
        #expect(draft.tokenRanges == [NSRange(location: 11, length: 8)])
        #expect(draft.trigger == nil)
    }

    @Test func `restored text that ends in an unknown command opens no list until the caret leaves it`() {
        var blank = ComposerDraft()
        blank.prepend(text: "look in /tmp", images: [])
        #expect(blank.trigger == nil)
        #expect(blank.tokenRanges.isEmpty)

        var appended = ComposerDraft(text: "First")
        appended.append(text: "look in /tmp", images: [])
        #expect(appended.trigger == nil)

        appended.replace(NSRange(location: appended.caret, length: 0), with: " /re")
        #expect(appended.trigger?.query == "re", "a new command still opens its list")
    }

    @Test func `text restored before a draft leaves the caret and the list where the user types`() {
        var draft = ComposerDraft(text: "then /re now", caret: 8)
        draft.prepend(text: "/review @a.swift", images: [], skills: ["review"])
        #expect(draft.text == "/review @a.swift\n\nthen /re now")
        #expect(draft.caret == 26)
        #expect(draft.trigger == ComposerTrigger(kind: .command, start: 23, query: "re"))
        #expect(draft.tokenRanges == [NSRange(location: 0, length: 7), NSRange(location: 8, length: 8)])
    }
}
