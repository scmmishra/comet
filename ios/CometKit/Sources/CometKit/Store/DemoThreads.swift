import Foundation

// The threads of the debug scenes, with the sample data of `notes/ios-mocks.html`. Each replaces one demo tab's session.
// Their rows are the ones the core's `thread-rows.ts` makes for their items. `rich`, `working` and `system` have none,
// as from a core that sends no rows.
public enum DemoThread: String, Sendable, CaseIterable {
    case conversation
    case rich
    case working
    case permission
    case question
    case queued
    case system
    case changesLong
    case compacting
    case compacted
    case loading
    case empty
    case folded
    case foldOpen
    case stopped
    case workingRows
    case running
    case selfStarted

    public var tabId: String {
        switch self {
        case .permission: "swipe"
        case .system: "plan"
        case .empty: "new"
        default: "redesign"
        }
    }

    func session(worstCase: Bool, now: Date) -> TabSessionState {
        func pick(_ normal: String, _ worst: String) -> String { worstCase ? worst : normal }
        let at = now.timeIntervalSince1970 * 1000
        var s = TabSessionState()
        s.history = .loaded
        switch self {
        case .conversation:
            s.items = Self.conversation(worstCase: worstCase, at: at)
            s.rows = Self.conversationRows
            s.open = ["fold:u1": true, "group:e1": true]
            s.context = worstCase ? ContextReading(percent: 96, tokens: 960_000, maxTokens: 1_000_000, model: nil) : ContextReading(percent: 27, tokens: 54_000, maxTokens: 200_000, model: nil)
        case .rich:
            s.items = [
                .user(id: "u1", text: pick("Also check light mode", "Also check light mode, and Dynamic Type at the largest size, while you are in there"), images: [], at: at, steered: true, waiting: nil),
                .permission(id: "p1", requestId: "r1", tool: "Bash", kind: "command", detail: "cargo test -p native", reason: nil, allowSession: true, answered: true),
                .question(id: "q1", requestId: "r2", questions: [Question(header: "Branch", question: "Which branch?", options: [QuestionOption(label: "main")], multiSelect: false)], answered: true),
                .text(id: "a1", text: """
                The tests pass. Build the app to check it on a phone:

                ```bash
                xcodebuild -scheme Comet \\
                  -destination 'platform=iOS Simulator,name=iPhone 17' build
                ```

                Three places set the theme:

                - `CometTheme.swift` holds the palette.
                - `RootView.swift` reads the system setting.
                - `TabsHomeView.swift` had the manual switch.

                | File | Role | Lines |
                | --- | --- | --- |
                | CometTheme.swift | Palette | 72 |
                | RootView.swift | Scheme | 84 |
                | TabsHomeView.swift | Switch | 573 |
                """, done: true, at: at, interrupted: nil),
            ]
        case .working:
            s.busy = true
            s.items = [
                .user(id: "u1", text: "Commit and push", images: [], at: at, steered: nil, waiting: nil),
                Self.command("t1", "git status", "Ran git status", output: "On branch main"),
                Self.command("t2", "git add -A", "Ran git add -A", output: ""),
                .tool(id: "t3", name: "Bash", summary: "cargo test -p native", file: nil, edits: nil, result: nil, kind: "command", label: pick("Running cargo test -p native", "Running cargo test -p native --all-features -- --test-threads=1 --nocapture swipe_actions")),
            ]
        case .permission:
            s.busy = true
            s.items = [
                .user(id: "u1", text: "Fix the double Close on swipe", images: [], at: at, steered: nil, waiting: nil),
                .thinking(id: "th1", text: "The swipe container wraps the whole card.", kind: "thought", label: "Thought for 5s"),
                Self.swipeEdit(id: "e1", worstCase: false),
                .text(id: "a1", text: pick("The swipe is on the row now. I want to run the native tests.", Array(repeating: "The swipe is on the row now, so a short pull shows Close and a long one closes the thread. The gesture used to sit on the card, which moved every row in it and drew Close twice.", count: 6).joined(separator: "\n\n")), done: true, at: at, interrupted: nil),
                .permission(id: "p1", requestId: "req-swipe", tool: "Bash", kind: "command", detail: pick("cargo test -p native", "rm -rf ios/.derived/Build/Intermediates.noindex/Comet.build && cargo test -p native --all-features -- --test-threads=1"), reason: "It checks the swipe fix against the native tests.", allowSession: true, answered: false),
            ]
            if worstCase {
                s.items.append(.permission(id: "p2", requestId: "req-push", tool: "Bash", kind: "command", detail: "git push", reason: nil, allowSession: false, answered: false))
            }
            s.rows = [
                .item(id: "u1"), .working(id: "working:u1", since: at - 14_000),
                .group(id: "group:th1", steps: ["th1", "e1"], live: false, summary: "Changed a file", kind: "edit"), .item(id: "a1"),
            ]
        case .question:
            s.busy = true
            s.items = [
                .user(id: "u1", text: "Commit and push", images: [], at: at, steered: nil, waiting: nil),
                Self.command("t1", "git status", "Ran git status", output: "7 files changed"),
                .text(id: "a1", text: "Seven files changed. Nothing is committed yet.", done: true, at: at, interrupted: nil),
                .question(id: "q1", requestId: "req-branch", questions: [
                    Question(header: "Branch", question: "Which branch should this go on?", options: [
                        QuestionOption(label: "main", description: "Commit and push straight to main"),
                        QuestionOption(label: "A new branch", description: pick("feat/ios-redesign, then open a PR", "shivam/feat/ios-redesign-with-a-very-long-branch-name, then open a pull request for review")),
                    ], multiSelect: false),
                    Question(header: "Checks", question: "Which checks should run first?", options: [
                        QuestionOption(label: "Unit tests"),
                        QuestionOption(label: "Lint"),
                    ], multiSelect: true),
                ], answered: false),
            ]
            s.rows = [.item(id: "u1"), .working(id: "working:u1", since: at - 6_000), .item(id: "t1"), .item(id: "a1")]
        case .queued:
            s.busy = true
            s.stopping = true
            s.items = [
                .user(id: "u1", text: "Commit and push", images: [], at: at, steered: nil, waiting: nil),
                Self.command("t1", "git status", "Ran git status", output: "7 files changed"),
                Self.command("t2", "cargo test -p native", "Ran cargo test -p native", output: "test result: ok. 120 passed"),
            ]
            s.rows = [.item(id: "u1"), .working(id: "working:u1", since: at - 41_000), .group(id: "group:t1", steps: ["t1", "t2"], live: true, summary: "Ran 2 commands", kind: "command")]
            s.queued = [
                QueuedMessage(id: "q1", text: pick("Also update the CHANGELOG", "Also update the CHANGELOG, bump the version in native/Cargo.toml, and tag the release")),
                QueuedMessage(id: "q2", text: "Then open a PR"),
            ]
        case .system:
            s.items = [
                .handoff(id: "h1", fromAgent: .claude, fromModel: "claude-opus-5-5", toAgent: .codex, toModel: "gpt-5-codex"),
                .notice(id: "n1", text: "Auto mode is not available. Comet fell back to Supervised.", warning: true, stopsTurn: nil),
                .text(id: "a1", text: "I started on the header, then you stopped me.", done: true, at: at, interrupted: .stopped),
                .compaction(id: "c1", status: "failed", preTokens: nil, postTokens: nil, error: "Could not compact the context. The thread is too short."),
                .notice(id: "n2", text: "Codex 0.48 is installed. Comet updated the session.", warning: false, stopsTurn: nil),
                .taskReport(id: "tr1", text: pick("Comet: The Claude Code subagent “Phase 2: kernel” finished.", "Comet: The Claude Code subagent “Phase 2: move the kernel's session runner, its store and every driver behind one interface” finished.")),
                .error(id: "e1", message: pick("API error: Overloaded. Try again in a moment.", #"API error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011CTp9XJb3vQmZk"}"#)),
                .changes(id: "ch1", files: [
                    ChangedFileSummary(path: "native/src/core_settings.rs", status: "modified", additions: 103, deletions: 0),
                    ChangedFileSummary(path: pick("native/src/scenes.rs", "native/src/some/very/deeply/nested/module/path/that/keeps/going/scenes.rs"), status: "modified", additions: 7, deletions: 1),
                ]),
            ]
        case .changesLong:
            s.items = Self.changesLong(worstCase: worstCase, at: at)
            s.rows = [.item(id: "u1"), .fold(id: "fold:u1", rows: [.item(id: "e1")], durationMs: nil, stopped: false), .item(id: "ch1")]
            s.open = ["fold:u1": true]
        case .compacting:
            s.busy = true
            s.items = Self.older + [
                .user(id: "u2", text: "/compact", images: [], at: at, steered: nil, waiting: nil),
                .compaction(id: "c1", status: "running", preTokens: nil, postTokens: nil, error: nil),
            ]
            s.rows = Self.olderRows + [.item(id: "c1")]
        case .compacted:
            s.items = Self.older + [
                .user(id: "u2", text: "/compact", images: [], at: at, steered: nil, waiting: nil),
                .compaction(id: "c1", status: "done", preTokens: worstCase ? 1_284_000 : 184_000, postTokens: worstCase ? 112_000 : 12_000, error: nil),
                .user(id: "u3", text: "Now fix the header", images: [], at: at, steered: nil, waiting: nil),
                .thinking(id: "th2", text: "The header draws no background.", kind: "thought", label: "Thought for 4s"),
                .text(id: "a3", text: "The header has no background, so thread text shows through it. I added a blur behind it.", done: true, at: at, interrupted: nil),
            ]
            s.rows = Self.olderRows + [
                .item(id: "c1"), .item(id: "u3"),
                .fold(id: "fold:u3", rows: [.item(id: "th2")], durationMs: nil, stopped: false), .item(id: "a3"),
            ]
        case .loading:
            s.history = .notLoaded
        case .empty:
            break
        case .folded:
            let (steps, summary) = Self.exploring(worstCase: worstCase)
            s.items = [.user(id: "u1", text: "Why does the swipe close two tabs?", images: [], at: at, steered: nil, waiting: nil)] + steps + [
                .text(id: "a1", text: "One swipe container wraps the whole project card, so each row adds its own `Close`.", done: true, at: at, interrupted: nil),
                .result(id: "x1", durationMs: worstCase ? 754_000 : 72_000, isError: false, stopped: nil),
            ] + Self.fixTurn(at: at)
            s.rows = [
                .item(id: "u1"),
                .fold(id: "fold:u1", rows: [.group(id: "group:th1", steps: steps.map(\.id), live: false, summary: summary, kind: "other")], durationMs: worstCase ? 754_000 : 72_000, stopped: false),
                .item(id: "a1"),
            ] + Self.fixTurnRows
        case .foldOpen:
            let (steps, summary) = Self.exploring(worstCase: worstCase)
            s.items = [.user(id: "u1", text: "Fix the double Close on swipe", images: [], at: at, steered: nil, waiting: nil)] + steps + [
                .text(id: "a1", text: "One container wraps the whole card. I moved the swipe to the row.", done: true, at: at, interrupted: nil),
                Self.swipeEdit(id: "e1", worstCase: worstCase),
                .text(id: "a2", text: "Now the native tests.", done: true, at: at, interrupted: nil),
                Self.command("t1", "cargo test -p native", "Ran cargo test -p native", output: "test result: ok. 120 passed"),
                .text(id: "a3", text: "The swipe is on the row now, and the tests pass.", done: true, at: at, interrupted: nil),
                .result(id: "x1", durationMs: 154_000, isError: false, stopped: nil),
            ]
            s.rows = [
                .item(id: "u1"),
                .fold(id: "fold:u1", rows: [
                    .group(id: "group:th1", steps: steps.map(\.id), live: false, summary: summary, kind: "other"),
                    .item(id: "a1"),
                    .item(id: "e1"),
                    .item(id: "a2"),
                    .item(id: "t1"),
                ], durationMs: 154_000, stopped: false),
                .item(id: "a3"),
            ]
            s.open = ["fold:u1": true, "group:th1": true]
        case .stopped:
            s.items = [
                .user(id: "u1", text: "Commit and push", images: [], at: at, steered: nil, waiting: nil),
                .thinking(id: "th1", text: "Check what changed first.", kind: "thought", label: "Thought for 2s"),
                Self.command("t1", "git status", "Ran git status", output: "7 files changed"),
                .tool(id: "t2", name: "Bash", summary: "git push", file: nil, edits: nil, result: ToolResult(output: "", isError: true, stopped: true), kind: "command", label: "Stopped git push"),
                .text(id: "a1", text: "I committed the changes, then you stopped me before the push.", done: true, at: at, interrupted: .stopped),
                .result(id: "x1", durationMs: 9_000, isError: false, stopped: true),
            ]
            s.rows = [
                .item(id: "u1"),
                .fold(id: "fold:u1", rows: [.group(id: "group:th1", steps: ["th1", "t1", "t2"], live: false, summary: "Ran 2 commands", kind: "command")], durationMs: 9_000, stopped: true),
                .item(id: "a1"),
            ]
        case .running:
            s.items = Self.conversation(worstCase: worstCase, at: at)
            s.rows = Self.conversationRows
            s.subagents = Self.subagents(worstCase: worstCase, at: at)
            s.earlierSubagents = Self.earlierSubagents(worstCase: worstCase, at: at)
            s.background = [
                BackgroundCommand(id: "b1", label: pick("mise run dev", "mise run dev -- --scene thread --snap /tmp/comet-shots/thread.png --size 1280x820 --theme light"), startedAt: at - 250_000),
            ]
        case .selfStarted:
            let report = ThreadItem.selfStarted(id: "self-started:ab54", text: pick(
                "A background command ended.",
                "This agent's report was delivered to you as a message from \"ab54f2c9-7d1e-4c8a-9b3f-61e0d2a4c7b8\" (its SubagentHandback call). Read it there; it is not repeated here."
            ), at: at)
            s.items = Self.conversation(worstCase: worstCase, at: at - 600_000) + [
                report,
                .text(id: "a3", text: "The review found one open case: a row that closes while its swipe is in flight.", done: true, at: at, interrupted: nil),
                .result(id: "x3", durationMs: 4_000, isError: false, stopped: nil),
            ]
            s.rows = Self.conversationRows + [.item(id: report.id), .item(id: "a3")]
        case .workingRows:
            s.busy = true
            let started = at - 75_000
            let (steps, summary) = Self.exploring(worstCase: worstCase)
            let running = ThreadItem.tool(
                id: "t9", name: "Bash", summary: "cargo test -p native", file: nil, edits: nil, result: nil, kind: "command",
                label: pick("Running cargo test -p native", "Running cargo test -p native --all-features -- --test-threads=1 --nocapture swipe_actions")
            )
            s.items = Self.older + [.user(id: "u1", text: "Fix the double Close on swipe", images: [], at: started, steered: nil, waiting: nil)] + steps + [running]
            s.rows = Self.olderRows + [
                .item(id: "u1"), .working(id: "working:u1", since: started),
                .group(id: "group:th1", steps: steps.map(\.id) + ["t9"], live: true, summary: summary, kind: "other"),
            ]
        }
        return s
    }

    // A first look around the code: a thought, two reads and a search. The worst case reads, runs, edits and searches
    // dozens of times. The summaries are the core's for these steps.
    static func exploring(worstCase: Bool) -> (steps: [ThreadItem], summary: String) {
        let thought = ThreadItem.thinking(id: "th1", text: "One container wraps the whole card, so the swipe moves every row.", kind: "thought", label: "Thought for 8s")
        guard worstCase else {
            return ([
                thought,
                .tool(id: "r1", name: "Read", summary: "TabsHomeView.swift", file: "ios/CometApp/Views/TabsHomeView.swift", edits: nil, result: ToolResult(output: "573 lines", isError: false), kind: "read", label: "Read TabsHomeView.swift"),
                .tool(id: "r2", name: "Grep", summary: "swipeActions", file: nil, edits: nil, result: ToolResult(output: "2 matches", isError: false), kind: "search", label: "Searched for swipeActions"),
                .tool(id: "r3", name: "Read", summary: "TabRow.swift", file: "ios/CometApp/Views/TabRow.swift", edits: nil, result: ToolResult(output: "88 lines", isError: false), kind: "read", label: "Read TabRow.swift"),
            ], "Read 2 files and searched code once")
        }
        let done = ToolResult(output: "", isError: false)
        let deep = "ios/CometApp/Views/Home/Sections/Projects/Rows/Components/Deeply/Nested"
        func tools(_ count: Int, _ kind: String, _ label: (Int) -> String, file: ((Int) -> String)? = nil) -> [ThreadItem] {
            (0..<count).map { i in .tool(id: "\(kind)\(i)", name: kind, summary: label(i), file: file?(i), edits: nil, result: done, kind: kind, label: label(i)) }
        }
        let steps = [thought]
            + tools(30, "read", { "Read \(deep)/settings_row_\($0)_with_a_long_name.swift" }, file: { "\(deep)/settings_row_\($0)_with_a_long_name.swift" })
            + tools(12, "command", { "Ran cargo test -p native --all-features -- --test-threads=1 swipe_\($0)" })
            + tools(9, "edit", { "Edited \(deep)/settings_\($0).swift" }, file: { "\(deep)/settings_\($0).swift" })
            + tools(5, "web", { "Searched the web for SwiftUI swipeActions inside a LazyVStack section \($0)" })
            + tools(4, "search", { "Searched for swipeActions(edge: .trailing, allowsFullSwipe: false) \($0)" })
        return (steps, "Ran 12 commands, changed 9 files, and performed 39 other actions")
    }

    static func fixTurn(at: Double) -> [ThreadItem] {
        [
            .user(id: "u2", text: "Fix it and run the tests", images: [], at: at, steered: nil, waiting: nil),
            .thinking(id: "th2", text: "Move the swipe to each row.", kind: "thought", label: "Thought for 3s"),
            swipeEdit(id: "e1", worstCase: false),
            command("t1", "cargo test -p native", "Ran cargo test -p native", output: "test result: ok. 120 passed"),
            .text(id: "a2", text: "The swipe is on the row now, and the tests pass.", done: true, at: at, interrupted: nil),
            .result(id: "x2", durationMs: 8_400, isError: false, stopped: nil),
        ]
    }

    static let fixTurnRows: [ThreadRow] = [
        .item(id: "u2"),
        .fold(id: "fold:u2", rows: [.group(id: "group:th2", steps: ["th2", "e1", "t1"], live: false, summary: "Changed a file and ran a command", kind: "other")], durationMs: 8_400, stopped: false),
        .item(id: "a2"),
    ]

    static func conversation(worstCase: Bool, at: Double) -> [ThreadItem] {
        [
            .user(id: "u1", text: worstCase ? "The swipe on home is broken. See the two Close buttons, and https://github.com/scmmishra/desk/issues/4821" : "The swipe on home is broken. See the two Close buttons.", images: [], at: at, steered: nil, waiting: nil),
            .thinking(id: "th1", text: "One container wraps the whole card, so the swipe moves every row.", kind: "thought", label: "Thought for 8s"),
            .tool(id: "r1", name: "Read", summary: "TabsHomeView.swift", file: "ios/CometApp/Views/TabsHomeView.swift", edits: nil, result: ToolResult(output: "573 lines", isError: false), kind: "read", label: "Read TabsHomeView.swift"),
            .tool(id: "r2", name: "Grep", summary: "swipeActions", file: nil, edits: nil, result: ToolResult(output: "2 matches", isError: false), kind: "search", label: "Searched for swipeActions"),
            .text(id: "a1", text: "One swipe container wraps the whole project card. So a swipe moves every row, and each row adds its own `Close`. I moved the swipe to the row in `ios/CometApp/Views/TabsHomeView.swift:12`.", done: true, at: at, interrupted: nil),
            swipeEdit(id: "e1", worstCase: worstCase),
            .tool(
                id: "o1", name: "comet.open_diff", summary: "scenes.rs", file: nil, edits: nil, result: ToolResult(output: "Opened Review in the view pane, at the file.", isError: false),
                kind: "other", label: "Opened the diff of scenes.rs", opened: .review(.git, path: "native/src/scenes.rs")
            ),
            .result(id: "x1", durationMs: 72_000, isError: false, stopped: nil),
        ]
    }

    static let conversationRows: [ThreadRow] = [
        .item(id: "u1"),
        .fold(id: "fold:u1", rows: [
            .group(id: "group:th1", steps: ["th1", "r1", "r2"], live: false, summary: "Read a file and searched code once", kind: "other"),
            .item(id: "a1"),
            .group(id: "group:e1", steps: ["e1", "o1"], live: false, summary: "Changed a file and performed 1 other action", kind: "other"),
        ], durationMs: 72_000, stopped: false),
    ]

    public static let runningSubagent = "s1"
    public static let doneSubagent = "s3"
    public static let waitingSubagent = "s5"
    public static let deepSubagent = "s8"
    public static let worktreeSubagent = "s9"
    public static let earlierSubagent = "e1"

    // A tree five levels deep, with one that needs the user and one in a worktree, then one running, one done and one
    // failed.
    static func subagents(worstCase: Bool, at: Double) -> [Subagent] {
        func pick<Value>(_ normal: Value, _ worst: Value) -> Value { worstCase ? worst : normal }
        let done = ToolResult(output: "", isError: false)
        return [
            Subagent(
                id: "s1", description: pick("Review the swipe fix for edge cases", "Review the swipe fix for edge cases, including a project with one row and a row that closes mid-swipe"),
                type: "general-purpose", agent: "claude", model: "Opus 5.5", status: "running", startedAt: at - 72_000, toolUses: 4,
                prompt: pick(
                    "Review the swipe fix in TabsHomeView.swift. Look for rows that close while a swipe is in flight, and for a project with one row.",
                    "Review the swipe fix in TabsHomeView.swift. Look for rows that close while a swipe is in flight, and for a project with one row. Then check every other list that has swipe actions, in light and dark mode, at the largest Dynamic Type size, and with VoiceOver on. Report each case you find with the file and the line."
                ),
                items: [
                    .tool(id: "s1-r1", name: "Read", summary: "TabsHomeView.swift", file: "ios/CometApp/Views/TabsHomeView.swift", edits: nil, result: done, kind: "read", label: "Read TabsHomeView.swift"),
                    .tool(id: "s1-r2", name: "Grep", summary: "swipeActions", file: nil, edits: nil, result: done, kind: "search", label: "Searched for swipeActions"),
                    .text(id: "s1-a1", text: "The swipe is on the row. One case is open: a row that closes while the swipe is in flight.", done: true, at: nil, interrupted: nil),
                    .tool(id: "s1-t1", name: "Bash", summary: "swift test --filter HomeTests", file: nil, edits: nil, result: nil, kind: "command", label: "Running swift test --filter HomeTests"),
                ]
            ),
            Subagent(
                id: "s5", parentId: "s1", description: pick("Check the docs for swipe actions", "Check the docs for swipeActions(edge:allowsFullSwipe:) and list every breaking change…"),
                agent: "antigravity", model: "Gemini Neon", effort: "high", role: "research", status: "running",
                asks: pick("Which one should I check?", "The docs have a page for iOS 18 and a page for iOS 26, and they disagree on what a full swipe does in a lazy stack. Which one should I check?"),
                startedAt: at - 38_000, toolUses: 6, prompt: "Check the docs for swipe actions.",
                items: [.tool(id: "s5-r1", name: "Read", summary: "swipe.md", file: nil, edits: nil, result: done, kind: "read", label: "Read swipe.md")]
            ),
            Subagent(id: "s6", parentId: "s5", description: "Read the release notes", agent: "codex", model: "GPT-6.3-Astra", effort: "low", status: "completed", startedAt: at - 30_000, endedAt: at - 21_000, summary: "Two entries mention swipe actions.", toolUses: 2, items: []),
            Subagent(id: "s7", parentId: "s6", description: "Trace the gesture through the list", agent: pick("claude", "gemini-cli"), model: "Sonnet 5.6", status: "running", startedAt: at - 20_000, items: []),
            Subagent(id: "s8", parentId: "s7", description: "Run the gesture tests", agent: "codex", model: "GPT-6-Sol", effort: "medium", role: "test", status: "running", startedAt: at - 9_000, summary: "Running the gesture tests", toolUses: 1, prompt: "Run the gesture tests.", items: []),
            Subagent(
                id: "s9", parentId: "s1", description: pick("Run the home tests on an iPad", "🦊 راجع اختبارات الشاشة الرئيسية 修复登录表单的重试错误并运行测试"), agent: "claude", model: "Sonnet 5.6", effort: "medium", role: "test",
                dir: pick("/Users/shivam/work/desk-ipad", "/Users/shivam/work/desk/.comet/worktrees/run-the-home-tests-on-an-ipad-in-portrait-and-landscape-9f8e7d6c"),
                branch: pick("ipad-tests", "comet/run-the-home-tests-on-an-ipad-in-portrait-9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f"),
                status: "failed", startedAt: at - pick(52_000, 7_477_000), endedAt: at, toolUses: pick(2, 1_284), prompt: "Run the home tests on an iPad.",
                items: [
                    .tool(id: "s9-t1", name: "Bash", summary: "swift test", file: nil, edits: nil, result: done, kind: "command", label: "Ran swift test"),
                    .error(id: "s9-e1", message: "Claude Code stopped with an API error: 529 Overloaded."),
                ]
            ),
            Subagent(id: "s2", description: "Port the file icon mapping", agent: "codex", model: "gpt-5-codex", status: "running", startedAt: at - 48_000, toolUses: 2),
            Subagent(
                id: "s3", description: pick("Find every use of TabsHomeView", "Find every use of TabsHomeView across the app, the widgets and the share extension, and list the ones that set their own swipe"),
                type: "Explore", agent: "claude", status: "completed", startedAt: at - 300_000, endedAt: at - 175_000,
                summary: pick(
                    "TabsHomeView is used in two places: HomeView and the debug scenes.",
                    "TabsHomeView is used in HomeView, the debug scenes, the widget's preview and the share extension. Only HomeView sets its own swipe, and it does so on the card, which is the bug."
                ),
                toolUses: 3, prompt: "Find every use of TabsHomeView and list the files.",
                items: [
                    .tool(id: "s3-r1", name: "Grep", summary: "TabsHomeView", file: nil, edits: nil, result: done, kind: "search", label: "Searched for TabsHomeView"),
                    .tool(id: "s3-r2", name: "Read", summary: "HomeView.swift", file: "ios/CometApp/Views/Home/HomeView.swift", edits: nil, result: done, kind: "read", label: "Read HomeView.swift"),
                    .tool(id: "s3-r3", name: "Read", summary: "Scenes.swift", file: "ios/CometApp/Debug/Scenes.swift", edits: nil, result: nil, kind: "read", label: "Read Scenes.swift"),
                    .text(id: "s3-a1", text: "TabsHomeView is used in **two** places: `HomeView` and the debug scenes.", done: true, at: nil, interrupted: nil),
                ]
            ),
            Subagent(id: "s4", description: "Check the Catalyst build", agent: "claude", status: "failed", startedAt: at - 200_000, endedAt: at - 169_000),
        ]
    }

    // The newest first, as the core sends them.
    static func earlierSubagents(worstCase: Bool, at: Double) -> [Subagent] {
        let reply = ThreadItem.text(id: "e1-a1", text: "The header keeps its place in **every** scene.", done: true, at: nil, interrupted: nil)
        let more = (0..<(worstCase ? 200 : 2)).map { i in
            Subagent(id: "m\(i)", description: "Migrate screen \(i + 1)", agent: "codex", model: "GPT-6-Sol", status: "completed", startedAt: at - 9_000_000, endedAt: at - 8_900_000, items: [])
        }
        return [
            Subagent(id: "e2", parentId: "e1", description: "Compare with the mock", agent: "antigravity", model: "Gemini Carbon", status: "completed", startedAt: at - 3_500_000, endedAt: at - 3_420_000, toolUses: 3, items: []),
            Subagent(id: "e1", description: "Review the header", agent: "codex", model: "GPT-6-Sol", effort: "medium", role: "review", status: "completed", startedAt: at - 3_600_000, endedAt: at - 3_413_000, summary: "The header keeps its place.", toolUses: 12, prompt: "Review the header in every scene.", items: [reply]),
            Subagent(id: "e3", description: "Compare with the old home", agent: "antigravity", status: "stopped", startedAt: at - 4_000_000, items: []),
        ] + more
    }

    static func changesLong(worstCase: Bool, at: Double) -> [ThreadItem] {
        let rows = (0..<(worstCase ? 600 : 120)).map { "        .row(\"Setting \($0)\", cx.value(\($0)))" }.joined(separator: "\n")
        let folders = ["native/src", "core/src/engine/git", "ios/CometApp/Views/Thread/Items", "core/src/drivers/antigravity", "protocol/src"]
        let files = (0..<(worstCase ? 140 : 40)).map { i in
            ChangedFileSummary(
                path: i % 7 == 3 ? "ios/CometApp/Views/Home/Sections/Projects/Rows/Components/Deeply/Nested/settings_row_\(i)_with_a_long_name.swift" : "\(folders[i % folders.count])/settings_\(i).rs",
                status: "modified",
                additions: (i * 37) % 400 + 1,
                deletions: (i * 11) % 90
            )
        }
        return [
            .user(id: "u1", text: "Show the core settings on every client", images: [], at: at, steered: nil, waiting: nil),
            .tool(
                id: "e1", name: "Write", summary: "core_settings.rs", file: "native/src/core_settings.rs",
                edits: [TextEditItem(before: "", after: rows)],
                result: ToolResult(output: "", isError: false), kind: "edit", label: "Edited core_settings.rs"
            ),
            .changes(id: "ch1", files: files),
        ]
    }

    static func swipeEdit(id: String, worstCase: Bool) -> ThreadItem {
        let file = worstCase ? "ios/CometApp/Views/Home/Sections/Projects/Rows/TabsHomeView.swift" : "ios/CometApp/Views/TabsHomeView.swift"
        return .tool(
            id: id, name: "Edit", summary: "TabsHomeView.swift", file: file,
            edits: [TextEditItem(
                before: "ForEach(group.tabs) { tab in\n  TabRow(tab: tab)\n}\n.swipeActions { closeButtons(group) }",
                after: "ForEach(group.tabs) { tab in\n  TabRow(tab: tab)\n    .swipeActions { closeButton(tab) }\n}"
            )],
            result: ToolResult(output: "", isError: false), kind: "edit", label: "Edited TabsHomeView.swift"
        )
    }

    static func command(_ id: String, _ command: String, _ label: String, output: String) -> ThreadItem {
        .tool(id: id, name: "Bash", summary: command, file: nil, edits: nil, result: ToolResult(output: output, isError: false), kind: "command", label: label)
    }

    static let olderRows: [ThreadRow] = [
        .fold(id: "fold:e0", rows: [.item(id: "e0")], durationMs: nil, stopped: false),
        .item(id: "a0"),
    ]

    static let older: [ThreadItem] = [
        swipeEdit(id: "e0", worstCase: false),
        .text(id: "a0", text: "The swipe is on the row now, and the tests pass.", done: true, at: nil, interrupted: nil),
    ]
}

// The model lists the demo agents offer. `long` is the length Claude Code and Codex send today, with older models and
// the default entry, which names the model it runs. The thread runs an older model, so the sheet opens with them shown.
// `manyEfforts` puts the thread on a model with seven effort levels.
public enum DemoModels: Sendable {
    case standard
    case long
    case manyEfforts

    static let olderModel = "claude-opus-4-1"
    static let manyEffortsModel = "gpt-6.3-astra"
    static let unknownEffort = "persistent-deliberation"
}

extension DemoFixture {
    static func agents(_ models: DemoModels) -> [AgentInfo] {
        let claudeEfforts = ["low", "medium", "high", "xhigh", "max"]
        let modes = PermissionMode.allCases
        let codexModes: [PermissionMode] = [.default, .acceptEdits, .bypassPermissions]
        var claude = [
            ModelOption(value: "claude-fable-5-2", label: "Fable 5.2", description: "Most capable, for long tasks", efforts: claudeEfforts, defaultEffort: "high", permissionModes: modes),
            ModelOption(value: "claude-opus-5-5", label: "Opus 5.5", description: "Best for complex work", efforts: claudeEfforts, defaultEffort: "high", fast: true, permissionModes: modes),
            ModelOption(value: "claude-sonnet-5-5", label: "Sonnet 5.5", description: "Fast, for everyday tasks", efforts: claudeEfforts, defaultEffort: "medium", permissionModes: modes),
            ModelOption(value: "claude-haiku-5-5", label: "Haiku 5.5", description: "Fastest", permissionModes: modes),
        ]
        var codex = [
            ModelOption(value: "gpt-5-codex", label: "gpt-5-codex", description: "Tuned for coding", efforts: ["low", "medium", "high"], defaultEffort: "medium", permissionModes: codexModes),
            ModelOption(value: "gpt-5", label: "gpt-5", description: "General model", efforts: ["low", "medium", "high"], defaultEffort: "medium", permissionModes: codexModes),
        ]
        if models != .standard {
            claude.insert(ModelOption(value: "default", label: "Default (recommended)", description: "Opus 5.5 · For complex work and everyday tasks", runs: "Opus 5.5", efforts: claudeEfforts, defaultEffort: "high", fast: true, permissionModes: modes), at: 0)
            claude += [
                ModelOption(value: "opus[1m]", label: "Opus 5.5 (1M context)", description: "For long sessions", efforts: claudeEfforts, defaultEffort: "high", permissionModes: modes),
                ModelOption(value: "sonnet[1m]", label: "Sonnet 5.5 (1M context)", description: "For long sessions, billed as extra usage", efforts: claudeEfforts, defaultEffort: "medium", permissionModes: modes),
                ModelOption(value: "opusplan", label: "Opus Plan Mode", description: "Opus in plan mode, else Sonnet", runs: "Opus 5.5", efforts: claudeEfforts, permissionModes: modes),
            ]
            claude += [DemoModels.olderModel, "claude-opus-4", "claude-sonnet-4-5", "claude-sonnet-4", "claude-haiku-4-5", "claude-3-7-sonnet"].map { value in
                ModelOption(value: value, label: value, description: "", efforts: ["low", "medium", "high"], permissionModes: modes, older: true)
            }
            codex.insert(ModelOption(value: DemoModels.manyEffortsModel, label: "GPT-6.3-Astra", description: "Deep reasoning for hard problems", efforts: ["minimal", "low", "medium", "high", "xhigh", "max", DemoModels.unknownEffort], defaultEffort: "high", permissionModes: codexModes), at: 0)
            codex += ["gpt-5-mini", "gpt-5-nano", "o4-mini", "o3", "gpt-4.1", "codex-mini-latest", "gpt-4o"].map { value in
                ModelOption(value: value, label: value, description: "", efforts: ["low", "medium", "high"], permissionModes: codexModes, older: value.hasPrefix("gpt-4") || value.hasPrefix("o"))
            }
        }
        return [
            AgentInfo(id: .claude, name: "Claude Code", state: "ready", version: AgentVersion(installed: "2.1.4", latest: "2.2.0", updateAvailable: true, updatable: true), models: claude, features: ["steer", "rewind", "restore-files", "native-restore-files", "fork", "rename", "delete", "slash-commands", "background-wake"]),
            AgentInfo(id: .codex, name: "Codex", state: "ready", version: AgentVersion(installed: "0.48.0", latest: "0.48.0", updateAvailable: false, updatable: true), models: codex, features: ["steer", "rewind", "live-rewind", "restore-files", "fork", "rename", "delete", "slash-commands"]),
            AgentInfo(id: .antigravity, name: "Antigravity", state: "signed-out", problem: "Sign in to Antigravity in Comet on your Mac to use it here.", models: [], features: []),
        ]
    }

    // In the core's order: built-in first, then the user's, then the project's.
    static func skills(worstCase: Bool) -> [Skill] {
        [
            Skill(
                name: "compact", description: "Summarise the thread to free up context",
                argumentHint: worstCase ? "<optional custom summarization instructions, such as what to keep from the review and the failing tests>" : "<optional custom summarization instructions>",
                builtin: true, group: "Claude Code"
            ),
            Skill(name: "code-review", description: "Review the current diff", argumentHint: "[target]", group: "User"),
            Skill(name: "humanizer", description: "Rewrite text so it reads like the writer", group: "User"),
            Skill(name: "file-pr", description: "File a concise pull request", ownProject: true, group: "project"),
            Skill(name: "babysit-pr", description: worstCase ? "Watch a pull request through review and CI, fix what fails, and answer every reviewer comment until it merges" : "Watch a PR through review and CI", ownProject: true, group: "project"),
        ]
    }
}
