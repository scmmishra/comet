import Foundation

// The demo data behind "Preview with Demo Data". The worst case swaps in long strings to test truncation.
struct DemoFixture {
    static let serverId = "demo"

    let mac: PairedMac
    let recentProjects: [String]
    let tabs: [TabInfo]
    let spaces: [String: Space]
    let tabBranches: [String: String]
    let sessions: [String: TabSessionState]
    let agents: [AgentInfo]
    let settings: CometSettings
    let skills: [String: [AgentId: [Skill]]]
    let commands: [String: [CommandInfo]]
    let reviews: [String: [ReviewFile]]
    let files: [String: [String]]
    let home: String
    let folders: [String: [FsEntry]]
    let lockedFolders: Set<String>
    let pastThreads: [String: [ThreadSummary]]

    init(worstCase: Bool, now: Date, thread: DemoThread? = nil, models: DemoModels = .standard) {
        func pick(_ normal: String, _ worst: String) -> String { worstCase ? worst : normal }
        func ago(_ seconds: Double) -> Double { (now.timeIntervalSince1970 - seconds) * 1000 }

        home = "/Users/shivam"
        let code = "\(home)/scmmishra"
        let desk = "\(code)/" + pick("desk", "comet-desktop-and-ios-companion-monorepo")
        let chatwoot = "\(home)/chatwoot/chatwoot"
        let clueless = "\(code)/clueless"
        func folder(_ parent: String, _ name: String, git: Bool = false) -> FsEntry {
            FsEntry(name: name, path: "\(parent)/\(name)", git: git, hidden: false)
        }
        lockedFolders = ["\(home)/Library"]
        folders = [
            home: [folder(home, "chatwoot"), folder(home, "Documents"), folder(home, "Downloads"), folder(home, "Library"), folder(home, "scmmishra")],
            code: [
                folder(code, (desk as NSString).lastPathComponent, git: true),
                folder(code, "clueless", git: true),
                folder(code, pick("rune", "rune-ui-framework-for-native-apps-with-a-very-long-folder-name"), git: true),
                folder(code, "reference"),
                folder(code, "notes"),
            ],
        ]

        mac = PairedMac(
            deviceId: "demo-mac",
            deviceName: "iPhone",
            hostname: pick("Shivam’s Laptop", "Shivam’s Extraordinarily Long MacBook Pro Name"),
            host: "shivams-laptop.tail.ts.net",
            ip: nil,
            port: 7420,
            serverId: Self.serverId
        )
        recentProjects = [desk, chatwoot, clueless]

        var tabs = [
            TabInfo(id: "redesign", title: pick("Redesign the iOS companion", "Redesign the iOS companion so every single state looks considered, even the rare ones"), project: desk, agent: .claude, model: "claude-opus-5-5", effort: "high"),
            TabInfo(id: "swipe", title: "Fix the double Close on swipe", project: desk, agent: .codex, model: "gpt-5-codex", effort: "high", permissionMode: .default),
            TabInfo(id: "plan", title: "Check the current phase of the plan", project: desk, agent: .claude, model: "claude-opus-5-5"),
            TabInfo(id: "faq", title: "Import FAQs into Captain", project: chatwoot, agent: .claude, model: "claude-sonnet-5-5"),
            TabInfo(id: "rails", title: "Bump Rails to 7.2", project: chatwoot, agent: .antigravity),
            TabInfo(id: "labels", title: "Label findings in bulk", project: clueless, agent: .codex, model: "gpt-5-codex"),
        ]

        if thread == .empty {
            tabs.insert(TabInfo(id: DemoThread.empty.tabId, title: "New thread", project: desk, agent: .claude, model: "claude-opus-5-5", effort: "high"), at: 0)
        }
        if thread == .system, let plan = tabs.firstIndex(where: { $0.id == "plan" }) {
            tabs[plan].agent = .codex
            tabs[plan].model = "gpt-5-codex"
            tabs[plan].effort = "high"
        }
        if let redesign = tabs.firstIndex(where: { $0.id == "redesign" }) {
            switch models {
            case .standard:
                break
            case .long:
                tabs[redesign].model = DemoModels.olderModel
            case .manyEfforts:
                tabs[redesign].agent = .codex
                tabs[redesign].model = DemoModels.manyEffortsModel
                tabs[redesign].effort = DemoModels.unknownEffort
                tabs[redesign].permissionMode = .default
            }
        }
        self.tabs = tabs

        let captainBranch = pick("feat/captain-faq", "shivam/feat/captain-faq-import-with-a-very-long-branch-name")
        spaces = [
            desk: Space(
                name: (desk as NSString).lastPathComponent, root: desk, branch: "main", upstream: SpaceUpstream(ahead: 2, behind: 0),
                changes: worstCase ? SpaceChanges(files: 148, additions: 12_408, deletions: 9_331) : SpaceChanges(files: 7, additions: 115, deletions: 207),
                pr: SpacePR(
                    number: 28, title: pick("Add remote access", "Add remote access over Tailscale with Ed25519 pairing and a QR flow"),
                    url: "https://github.com/scmmishra/desk/pull/28", state: "OPEN", draft: false,
                    checks: worstCase ? SpaceChecks(passed: 11, failed: 2, pending: 1) : SpaceChecks(passed: 6, failed: 0, pending: 0)
                )
            ),
            chatwoot: Space(name: "chatwoot", root: chatwoot, branch: captainBranch, upstream: nil, changes: SpaceChanges(files: 9, additions: 412, deletions: 38), pr: nil),
            clueless: Space(name: "clueless", root: clueless, branch: "main", upstream: nil, changes: SpaceChanges(files: 0, additions: 0, deletions: 0), pr: nil),
        ]
        tabBranches = ["rails": "main"]

        func session(_ items: [ThreadItem], busy: Bool = false, unread: Bool = false) -> TabSessionState {
            var s = TabSessionState()
            s.history = .loaded
            s.busy = busy
            s.unread = unread
            s.items = items
            return s
        }

        var agents = Self.agents(models)
        let iso = ISO8601DateFormatter()
        func resets(in seconds: Double) -> String { iso.string(from: now.addingTimeInterval(seconds)) }
        agents[0].account = AgentAccount(plan: "max")
        agents[0].usage = PlanUsage(windows: [
            UsageWindow(id: "five_hour", label: "Session", percent: worstCase ? 97 : 42, resetsAt: resets(in: 2 * 3600 + 14 * 60)),
            UsageWindow(id: "seven_day", label: "This week", percent: worstCase ? 84 : 18, resetsAt: resets(in: 4 * 86_400)),
        ])
        agents[1].account = AgentAccount(plan: "pro")
        agents[1].usage = PlanUsage(windows: [
            UsageWindow(id: "primary", label: "Session", percent: 9, resetsAt: resets(in: 38 * 60)),
            UsageWindow(id: "secondary", label: "This week", percent: 31),
        ])
        agents[2].usageProblem = "Sign in to Antigravity to see your plan usage."
        self.agents = agents
        settings = CometSettings(
            threads: ThreadDefaults(agent: .claude, followUp: .steer),
            agents: [
                "claude": AgentDefaults(model: "claude-opus-5-5", effort: "high", permissionMode: .auto),
                "codex": AgentDefaults(model: "gpt-5-codex", effort: "medium", permissionMode: .default),
                "antigravity": AgentDefaults(model: "default", effort: nil, permissionMode: .default),
            ],
            projects: [
                desk: ProjectSettings(name: pick("Comet", "Comet, the desktop app and its iOS companion"), color: "purple"),
                chatwoot: ProjectSettings(color: "blue"),
            ]
        )
        skills = [desk: [.claude: Self.skills(worstCase: worstCase)]]
        commands = [desk: Self.commands(worstCase: worstCase)]
        reviews = [desk: Self.reviewFiles(worstCase: worstCase)]
        files = [desk: [
            "ios/CometApp/Views/TabsHomeView.swift",
            "native/src/tabs.rs",
            "core/src/desktop/tabs.ts",
            pick("core/src/desktop/tabs.test.ts", "core/src/some/very/deeply/nested/module/path/that/keeps/going/desktop/tabs-with-a-very-long-file-name-that-keeps-going.test.ts"),
            "README.md",
            "native/Cargo.toml",
        ]]

        let swipeDetail = pick("cargo test -p native", "rm -rf ios/.derived/Build/Intermediates.noindex/Comet.build")
        var sessions: [String: TabSessionState] = [
            "redesign": session([
                .user(id: "u1", text: "Rebuild every state of the iOS companion from the mocks.", images: [], at: ago(40), steered: nil, waiting: nil),
                .text(id: "a1", text: "I will start with the home screen and its states.", done: true, at: ago(20), interrupted: nil),
                .tool(id: "t1", name: "Write", summary: "notes/ios-mocks.html", file: "notes/ios-mocks.html", edits: nil, result: nil, kind: "edit", label: pick("Writing ios-mocks.html", "Running xcodebuild -scheme Comet -destination platform=iOS Simulator")),
            ], busy: true),
            "swipe": session([
                .user(id: "u2", text: "The swipe on home is broken. See the two Close buttons.", images: [], at: ago(230), steered: nil, waiting: nil),
                .text(id: "a2", text: "One swipe container wraps the whole project card. I moved the swipe to the row.", done: true, at: ago(210), interrupted: nil),
                .permission(id: "p2", requestId: "req-swipe", tool: "Bash", kind: "command", detail: swipeDetail, reason: "Runs the native tests after the change.", allowSession: true, answered: false),
            ], busy: true),
            "plan": session([
                .user(id: "u3", text: "Check the current phase of the plan.", images: [], at: ago(780), steered: nil, waiting: nil),
                .text(id: "a3", text: "**Phase 1 is in progress.** The home screen and Settings come first.", done: true, at: ago(750), interrupted: nil),
            ], unread: true),
            "faq": session([
                .user(id: "u4", text: "Import the FAQs into Captain.", images: [], at: ago(8_000), steered: nil, waiting: nil),
                .text(id: "a4", text: "Imported 42 FAQs into Captain.", done: true, at: ago(7_900), interrupted: nil),
            ]),
            "rails": session([
                .user(id: "u5", text: "Bump Rails to 7.2.", images: [], at: ago(100_000), steered: nil, waiting: nil),
                .text(id: "a5", text: "Rails is on 7.2. The test suite passes.", done: true, at: ago(99_000), interrupted: nil),
            ]),
            "labels": session([
                .user(id: "u6", text: "Label the findings in bulk.", images: [], at: ago(280_000), steered: nil, waiting: nil),
                .text(id: "a6", text: "Labelled 18 findings.", done: true, at: ago(279_000), interrupted: nil),
            ]),
        ]
        if let thread {
            sessions[thread.tabId] = thread.session(worstCase: worstCase, now: now)
        }
        self.sessions = sessions

        // The `PAST` rows of `notes/ios-mocks.html`. clueless has none, for the empty list.
        func past(_ id: String, _ agent: AgentId, _ title: String, branch: String, project: String, days: Double) -> ThreadSummary {
            ThreadSummary(id: id, agent: agent, title: title, branch: branch, updatedAt: ago(days * 86_400), project: project)
        }
        pastThreads = [
            desk: [
                past("past-pairing", .claude, pick("Plan the iOS pairing flow", "Plan the iOS pairing flow with Tailscale, the QR code and the manual code, and what happens when each fails"), branch: pick("main", "shivam/feat/pairing-over-tailscale-with-ed25519-keys"), project: desk, days: 1.1),
                past("past-scroll", .codex, "Fix the iOS scroll to the end", branch: "fix/scroll-end", project: desk, days: 1.2),
                past("past-pages", .claude, "Page long threads in the core", branch: "main", project: desk, days: 4.1),
                past("past-catalyst", .antigravity, "Check the Catalyst build", branch: "main", project: desk, days: 5.1),
                past("past-picker", .claude, "Port the model picker to Rune", branch: "feat/rune-port", project: desk, days: 6.1),
                past("past-icons", .codex, "Draw file icons in the palette", branch: "main", project: desk, days: 26),
                past("past-sqlite", .claude, "Move threads into SQLite", branch: "feat/loop-store", project: desk, days: 33),
            ],
            chatwoot: [
                past("past-feedback", .claude, "Reply to the iOS beta feedback", branch: "main", project: chatwoot, days: 37),
            ],
            clueless: [],
        ]
    }

    // Every file of the demo's projects, as the file screen shows it.
    static func terminal(_ id: String) -> TerminalScreen {
        var screen = TerminalScreen(id: id)
        (screen.rev, screen.cols, screen.running) = (1, 100, id == "command-test")
        screen.text = """
        \u{1b}[0;2m$ mise run check\u{1b}[0m
        \u{1b}[0;38;5;4m[typecheck]\u{1b}[0m $ tsc -p core && tsc -p protocol
        \u{1b}[0;38;5;5m[test]\u{1b}[0m $ bun test core protocol

        core/src/engine/terminal/vt.test.ts:
        \u{1b}[0;38;5;2m✓\u{1b}[0m answers where the cursor is and what the terminal is \u{1b}[0;2m[0.34ms]\u{1b}[0m
        \u{1b}[0;38;5;1m✗\u{1b}[0m \u{1b}[0;1mlines hold spaces where the screen is blank\u{1b}[0m \u{1b}[0;2m[0.07ms]\u{1b}[0m

        \u{1b}[0;38;5;1merror\u{1b}[0m: expect(received).toBe(expected)

        \u{1b}[0;2mExpected:\u{1b}[0m \u{1b}[0;38;5;2m"a   b"\u{1b}[0m
        \u{1b}[0;2mReceived:\u{1b}[0m \u{1b}[0;38;5;1m"a[3Cb"\u{1b}[0m
              at \u{1b}[0;4;38;5;6m/Users/shivam/scmmishra/desk/core/src/engine/terminal/vt.test.ts:108:47\u{1b}[0m

        \u{1b}[0;7m FAIL \u{1b}[0m \u{1b}[0;48;5;3m 1 of 13 \u{1b}[0m \u{1b}[0;38;2;232;110;60mRan 13 tests across 2 files.\u{1b}[0m [965.00ms]
        \u{1b}[0;2m[Process exited with code 101]\u{1b}[0m
        """
        return screen
    }

    static func file(_ path: String) -> FileContent {
        .text("""
        // \(path)
        import SwiftUI

        struct TabsHomeView: View {
            @Bindable var store: CometStore
            static let rowHeight: CGFloat = 54

            var body: some View {
                ForEach(store.groups) { group in
                    ProjectHeader(name: group.name, count: group.tabs.count)
                    ForEach(group.tabs) { tab in
                        TabRow(tab: tab)
                            .swipeActions { closeButton(tab) }
                    }
                }
            }

            /* A short pull shows Close. A long one closes the thread. */
            private func closeButton(_ tab: TabInfo) -> some View {
                Button("Close", role: .destructive) { store.closeTab(tab.id) }
            }
        }
        """, truncated: false)
    }

    // A past thread opened in demo mode: its first message and a short reply.
    static func pastSession(_ thread: ThreadSummary) -> TabSessionState {
        var s = TabSessionState()
        s.history = .loaded
        s.items = [
            .user(id: "\(thread.id)-u1", text: "\(thread.title).", images: [], at: thread.updatedAt - 60_000, steered: nil, waiting: nil),
            .text(id: "\(thread.id)-a1", text: "Done. The change is on `\(thread.branch ?? "main")`.", done: true, at: thread.updatedAt, interrupted: nil),
            .result(id: "\(thread.id)-r1", durationMs: 60_000, isError: false, stopped: nil),
        ]
        return s
    }
}
