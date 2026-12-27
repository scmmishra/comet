import Foundation
import Testing
@testable import CometKit

@MainActor
struct CometStoreThreadTests {
    private let desk = "/repo/desk"

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func store() throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "t1", title: "One", project: desk, agent: .claude, model: "opus", effort: "max", permissionMode: .auto),
            TabInfo(id: "t2", title: "Two", project: desk, agent: .claude),
            TabInfo(id: "t3", title: "Three", project: desk, agent: .claude),
        ], active: "t1"))
        store.handleIncoming(try decode("""
        {"type": "agents", "agents": [
          {"id": "claude", "name": "Claude Code", "state": "ready", "features": ["slash-commands"], "models": [
            {"value": "opus", "label": "Opus", "description": "Best", "efforts": ["low", "high", "max"], "defaultEffort": "high", "fast": true, "permissionModes": ["default", "acceptEdits", "auto", "bypassPermissions"]},
            {"value": "haiku", "label": "Haiku", "description": "Fast", "efforts": [], "fast": false, "permissionModes": ["default", "auto"]},
            {"value": "default", "label": "Default (recommended)", "runs": "Opus 5.5", "description": "Opus 5.5 · For complex work", "efforts": ["low", "high"], "fast": false, "permissionModes": ["default"]},
            {"value": "claude-opus-4-1", "label": "claude-opus-4-1", "description": "", "efforts": [], "fast": false, "permissionModes": ["default"], "older": true}
          ]},
          {"id": "codex", "name": "Codex", "state": "ready", "features": [], "models": [
            {"value": "gpt-5-codex", "label": "GPT-5 Codex", "runs": "gpt-5.1-codex", "description": "Coding", "efforts": ["low", "medium"], "defaultEffort": "medium", "fast": false, "permissionModes": ["default", "acceptEdits"]}
          ]},
          {"id": "antigravity", "name": "Antigravity", "state": "signed-out", "problem": "Sign in on the Mac.", "features": [], "models": []}
        ]}
        """))
        store.handleIncoming(.settings(CometSettings(threads: ThreadDefaults(agent: .claude, followUp: .steer), agents: [
            "codex": AgentDefaults(model: "gpt-5-codex", effort: "medium", permissionMode: .auto),
        ])))
        return store
    }

    @Test func `the picker lists current models, and older ones only once asked`() throws {
        let claude = try #require(try store().agent(.claude))
        #expect(claude.hasOlderModels)
        #expect(claude.models(showingOlder: false).map(\.value) == ["opus", "haiku", "default"])
        #expect(claude.models(showingOlder: true).map(\.value) == ["opus", "haiku", "default", "claude-opus-4-1"])
        let codex = try #require(try store().agent(.codex))
        #expect(!codex.hasOlderModels)
    }

    @Test func `the default entry keeps its label, and names the model it runs in its subtitle and on the chip`() throws {
        let option = try #require(try store().agent(.claude)?.model("default"))
        #expect(option.label == "Default (recommended)")
        #expect(option.subtitle == "Opus 5.5 · For complex work")
        #expect(option.name == "Opus 5.5")
        let opus = try #require(try store().agent(.claude)?.model("opus"))
        #expect(opus.subtitle == "Best")
        #expect(opus.name == "Opus")
        let plan = ModelOption(value: "opusplan", label: "Opus Plan Mode", description: "Plan with Opus", runs: "Opus 5.5", permissionModes: [.default])
        #expect(plan.subtitle == "Opus 5.5 · Plan with Opus")
    }

    @Test(arguments: [("xhigh", "Extra high"), ("minimal", "Minimal"), ("persistent-deliberation", "Persistent-deliberation"), ("", "")])
    func `an effort reads as a name, and an unknown one is capitalised`(effort: String, label: String) {
        #expect(ModelOption.effortLabel(effort) == label)
    }

    @Test func `the permission modes read as the Mac app names them`() {
        #expect(PermissionMode.allCases.map(\.displayName) == ["Plan", "Supervised", "Auto-accept edits", "Auto", "Full access"])
        #expect(PermissionMode.allCases.map(\.summary) == [
            "Plans first, and asks before it runs commands or changes files.",
            "Asks before commands and file changes.",
            "Makes edits, and asks before anything else.",
            "Approves routine actions, asks about the rest.",
            "Edits and runs commands without asking.",
        ])
    }

    @Test func `a model option carries its effort levels`() throws {
        let store = try store()
        let opus = try #require(store.agent(.claude)?.model("opus"))
        #expect(opus.efforts == ["low", "high", "max"])
        #expect(opus.defaultEffort == "high")
        #expect(store.agent(.codex)?.model("gpt-5-codex")?.name == "gpt-5.1-codex", "a model is named by what it runs")
        #expect(store.agent(.antigravity)?.isReady == false)
        #expect(store.agent(.antigravity)?.stateSentence == "Antigravity is not signed in")
    }

    @Test func `effort and mode change on the tab, and a model drops what it lacks`() throws {
        let store = try connected()
        store.setEffort(tabId: "t1", "low")
        #expect(store.tabs[0].effort == "low")
        store.setEffort(tabId: "t1", nil)
        #expect(store.modelChoice(for: store.tabs[0]).shownEffort(of: store.agent(.claude)?.model("opus")) == "high", "no effort shows the model's default")
        store.setEffort(tabId: "t1", "max")
        store.pickModel(tabId: "t1", agent: .claude, model: "haiku")
        #expect((store.tabs[0].model, store.tabs[0].effort, store.tabs[0].permissionMode) == ("haiku", nil, .auto))
        store.setPermissionMode(tabId: "t1", .default)
        #expect(store.tabs[0].permissionMode == .default)
    }

    @Test func `a model of another agent hands the thread over from that agent's defaults`() throws {
        let store = try connected()
        store.pickModel(tabId: "t1", agent: .codex, model: "gpt-5-codex")
        let tab = store.tabs[0]
        #expect((tab.agent, tab.model, tab.effort) == (.codex, "gpt-5-codex", "medium"))
        #expect(tab.permissionMode == .default, "Codex's model has no Auto, so the mode falls back")
        #expect(ModelChoice.modes(for: store.agent(.codex)?.model("gpt-5-codex")) == [.default, .acceptEdits])
        #expect(ModelChoice.modes(for: nil) == [.default, .acceptEdits, .bypassPermissions])
    }

    @Test func `a busy thread keeps its agent`() throws {
        let store = try connected()
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: true)))
        store.pickModel(tabId: "t1", agent: .codex, model: "gpt-5-codex")
        #expect(store.tabs[0].agent == .claude)
        store.pickModel(tabId: "t1", agent: .claude, model: "haiku")
        #expect(store.tabs[0].model == "haiku", "a model of the same agent still changes")
    }

    @Test(arguments: [("codex", "running", AgentId.claude), (nil, "running", .codex), ("codex", "completed", .codex)] as [(String?, String, AgentId)])
    func `an idle thread keeps its agent only while a delegated task runs`(agent: String?, status: String, kept: AgentId) throws {
        let store = try connected()
        let named = agent.map { #""agent": "\#($0)", "# } ?? ""
        let event = #"{"kind": "subagent", "subagent": {"id": "s1", "description": "Review", \#(named)"status": "\#(status)", "startedAt": 1, "toolUses": 0, "items": []}}"#
        store.handleIncoming(.sessionEvent(tabId: "t1", event: try JSONDecoder().decode(ThreadEvent.self, from: Data(event.utf8))))
        store.pickModel(tabId: "t1", agent: .codex, model: "gpt-5-codex")
        #expect(store.tabs[0].agent == kept)
    }

    @Test func `skills arrive per agent, and list only for an agent that runs slash commands`() throws {
        let store = try store()
        store.handleIncoming(try decode("""
        {"type": "project", "project": "\(desk)", "part": "skills", "value": {
          "claude": [{"name": "pdf", "description": "Reads PDFs", "argumentHint": "[file]", "ownProject": false, "group": "User"}],
          "codex": [{"name": "plan", "description": "Plans", "ownProject": true, "group": "project"}],
          "antigravity": null
        }}
        """))
        #expect(store.skills(project: desk, agent: .claude).map(\.name) == ["pdf"])
        let start = ComposerTrigger(kind: .command, start: 0, query: "")
        #expect(store.commandSections(project: desk, agent: .claude, commands: CometCommand.allCases, trigger: start).map(\.title) == ["Comet", "User"])
        #expect(store.commandSections(project: desk, agent: .codex, commands: CometCommand.allCases, trigger: start).map(\.title) == ["Comet"], "without slash-commands, a skill is not offered")
        let later = ComposerTrigger(kind: .command, start: 6, query: "")
        #expect(store.commandSections(project: desk, agent: .claude, commands: CometCommand.allCases, trigger: later).map(\.title) == ["User"], "Comet's own commands run only from the start")
        #expect(store.commandSections(project: desk, agent: .codex, commands: CometCommand.allCases, trigger: later).isEmpty)
    }

    @Test func `a project's own models show there, and the agent's everywhere else`() throws {
        let store = try connected(features: [CometProtocol.projectModels])
        let asked = { store.sentForTesting!.filter { $0.contains(#""part":"models""#) }.count }
        store.sentForTesting = []
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "One", project: desk, agent: .codex, model: "gpt-5-codex"), TabInfo(id: "t2", title: "Two", project: "/repo/web", agent: .codex, model: "gpt-5-codex")], active: "t1"))
        store.requestModels(project: desk)
        #expect(asked() >= 1)
        store.handleIncoming(try decode("""
        {"type": "project", "project": "\(desk)", "part": "models", "value": {"newcomer": [], "claude": null, "codex": [
          {"value": "gpt-5-codex", "label": "GPT-5 Codex", "description": "Coding", "efforts": ["low", "medium"], "defaultEffort": "low", "fast": true, "defaultFast": true, "permissionModes": ["default"]}
        ]}}
        """))
        #expect(store.tabs.map(store.isFast(for:)) == [true, false])
        #expect(store.tabs.map { store.modelLabel(for: $0).effort } == ["Low", "Medium"])
        #expect(store.agents(in: desk).map(\.models.count) == [4, 1, 0], "an agent the project says nothing about keeps its own list")
        store.pickModel(tabId: "t1", agent: .codex, model: "gpt-5-codex")
        store.setFast(tabId: "t1", false)
        #expect(store.tabs[0].fast == false)
        store.handleIncoming(try decode(#"{"type": "project", "project": "\#(desk)", "part": "models", "value": {"codex": null}}"#))
        #expect(store.modelLabel(for: store.tabs[0]).effort == "Medium")

        let older = try connected(features: [])
        older.sentForTesting = []
        older.requestModels(project: desk)
        #expect(older.sentForTesting == [], "an older core answers a part it does not know with an error")
    }

    @Test func `a file search keeps the last answer while the next one comes`() throws {
        let store = try store()
        store.searchFiles(project: desk, query: "ta")
        #expect(store.fileResults(project: desk, query: "ta") == FileResults(paths: [], state: .searching))
        store.handleIncoming(try decode(#"{"type": "files.found", "project": "\#(desk)", "query": "ta", "paths": ["src/tabs.rs", "src/tail.ts"], "reqId": "files-1"}"#))
        #expect(store.fileResults(project: desk, query: "ta") == FileResults(paths: ["src/tabs.rs", "src/tail.ts"], state: .done))

        store.searchFiles(project: desk, query: "tabs")
        #expect(store.fileResults(project: desk, query: "tabs") == FileResults(paths: ["src/tabs.rs"], state: .searching))
        store.handleIncoming(.filesFound(project: desk, query: "tabs", paths: [], reqId: "files-1"))
        #expect(store.fileResults(project: desk, query: "tabs").state == .searching, "an answer to an older search is dropped")
        store.handleIncoming(.error(message: "No such folder", detail: nil, reqId: "files-2"))
        #expect(store.fileResults(project: desk, query: "tabs") == FileResults(paths: [], state: .failed))
        #expect(store.notice == nil, "a failed search is not an app error")
    }

    @Test func `the back button dot says what another thread needs`() throws {
        let store = try store()
        #expect(store.otherAttention(excluding: "t1") == nil)
        store.handleIncoming(.sessionEvent(tabId: "t2", event: .item(.text(id: "a", text: "Done", done: true, at: nil, interrupted: nil))))
        #expect(store.otherAttention(excluding: "t1") == .unread)
        store.handleIncoming(.sessionEvent(tabId: "t3", event: .item(.permission(id: "p", requestId: "r", tool: "Bash", kind: "command", detail: "ls", reason: nil, allowSession: false, answered: false))))
        #expect(store.otherAttention(excluding: "t1") == .needsYou)
        #expect(store.otherAttention(excluding: "t3") == .unread, "a thread's own request does not count")
    }

    @Test func `items before the newest finished compaction are summarized`() {
        var session = TabSessionState()
        session.items = [
            .text(id: "a", text: "old", done: true, at: nil, interrupted: nil),
            .compaction(id: "c1", status: "done", preTokens: nil, postTokens: nil, error: nil),
            .text(id: "b", text: "mid", done: true, at: nil, interrupted: nil),
            .compaction(id: "c2", status: "done", preTokens: 10, postTokens: 2, error: nil),
            .compaction(id: "c3", status: "failed", preTokens: nil, postTokens: nil, error: "Too short"),
        ]
        #expect(session.summarizedBefore == 3)
    }

    @Test func `sending a draft clears it`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        store.drafts["redesign"] = ComposerDraft(text: "  ")
        store.sendDraft(tabId: "redesign")
        #expect(store.drafts["redesign"] != nil, "a blank draft stays")
        store.drafts["redesign"] = ComposerDraft(text: "Ship it")
        store.sendDraft(tabId: "redesign")
        #expect(store.drafts["redesign"] == nil)
        guard case .user(_, "Ship it", _, _, _, _, _) = store.session(for: "redesign").items.last else {
            Issue.record("the draft went out as a message")
            return
        }
    }

    @Test func `Send takes the user's follow-up, the swipe the other, and a slash command always queues`() throws {
        let store = try store()
        store.handleIncoming(try decode(#"{"type": "agents", "agents": [{"id": "claude", "name": "Claude Code", "state": "ready", "features": ["steer"], "models": []}]}"#))
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: true)))
        store.sentForTesting = []
        let followUps = { (store.sentForTesting ?? []).compactMap { (try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any])?["followUp"] as? String } }

        store.drafts["t1"] = ComposerDraft(text: "Also check light mode")
        #expect(store.followUpChoice(tabId: "t1")?.other == .queue)
        store.sendDraft(tabId: "t1")
        store.drafts["t1"] = ComposerDraft(text: "And dark mode")
        store.sendDraft(tabId: "t1", followUp: .queue)
        store.drafts["t1"] = ComposerDraft(text: "/compact")
        #expect(store.followUpChoice(tabId: "t1")?.other == nil)
        store.sendDraft(tabId: "t1")
        #expect(followUps() == ["steer", "queue", "queue"])
        #expect(store.followUpChoice(tabId: "t2") == nil, "an idle thread has no follow-up")
    }

    @Test func `requests wait in the order they came, and an answer brings the next one`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        func ask(_ id: String, kind: String, tool: String, detail: String, reason: String?) {
            store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.permission(id: id, requestId: id, tool: tool, kind: kind, detail: detail, reason: reason, allowSession: false, answered: false))))
        }
        store.sentForTesting = []
        ask("a", kind: "command", tool: "Bash", detail: "bun test", reason: "")
        ask("b", kind: "mcp", tool: "linear", detail: "", reason: "It reads an issue")
        #expect(store.session(for: "t1").pendingPermissions.map(\.requestId) == ["a", "b"])
        #expect(store.session(for: "t1").pendingPermission?.title == "Run a command?")
        #expect(store.session(for: "t1").pendingPermission?.reason == nil, "an empty reason is none")
        store.answerPermission(tabId: "t1", requestId: "a", answer: .allow)
        let next = try #require(store.session(for: "t1").pendingPermission)
        #expect((next.requestId, next.title, next.detail) == ("b", "Use linear?", "linear"), "a request with no detail shows its tool")
    }

    @Test func `answering a permission with cancel sends cancel and marks it answered`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.permission(id: "p1", requestId: "req-1", tool: "Bash", kind: "command", detail: "rm -rf build", reason: nil, allowSession: true, answered: false))))
        store.sentForTesting = []
        store.answerPermission(tabId: "t1", requestId: "req-1", answer: .cancel)
        #expect(store.session(for: "t1").pendingPermission == nil)
        let payload = try #require(store.sentForTesting?.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        #expect(payload["type"] as? String == "permission.answer")
        #expect(payload["tabId"] as? String == "t1")
        #expect(payload["requestId"] as? String == "req-1")
        #expect(payload["answer"] as? String == "cancel")
    }

    @Test func `tab.moved updates project, clears stale branch and review, and requests space and plugins`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.handleIncoming(.threadBranch(tabId: "t1", branch: "old-branch"))
        store.requestReview(tabId: "t1", scope: .git)
        store.sentForTesting = []

        store.handleIncoming(.tabMoved(tabId: "t1", project: "/repo/desk-wt"))
        #expect(store.tabs[0].project == "/repo/desk-wt")
        #expect(store.branchFor(tab: store.tabs[0]) == nil)
        #expect(store.reviews["t1"] == nil)
        let parts = try (store.sentForTesting ?? []).compactMap { text -> String? in
            let obj = try #require(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
            guard obj["type"] as? String == "project.get", obj["project"] as? String == "/repo/desk-wt" else { return nil }
            return obj["part"] as? String
        }
        #expect(parts == ["space", "plugins"])

        store.sentForTesting = []
        store.handleIncoming(.tabMoved(tabId: "missing", project: "/repo/other"))
        #expect(store.sentForTesting?.isEmpty == true)
    }

    @Test func `fast mode saves on the tab and clears when switching to a model without fast mode`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.sentForTesting = []
        store.setFast(tabId: "t1", true)
        #expect(store.tabs[0].fast == true)
        #expect(store.isFast(for: store.tabs[0]))
        let saved = try #require(store.sentForTesting?.last.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        #expect(saved["type"] as? String == "tabs.save")
        #expect((saved["tabs"] as? [[String: Any]])?.first?["fast"] as? Bool == true)

        store.setFast(tabId: "t1", false)
        #expect(!store.isFast(for: store.tabs[0]))

        store.setFast(tabId: "t1", true)
        store.pickModel(tabId: "t1", agent: .claude, model: "haiku")
        #expect(store.tabs[0].fast == nil)
        #expect(!store.isFast(for: store.tabs[0]))
    }

    @Test func `a tab with no speed picked shows the speed its model runs at, and Standard turns Fast off`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.sentForTesting = []
        let models = #"{"id":"codex","models":[{"value":"gpt-5-codex","label":"GPT-5 Codex","description":"","efforts":[],"fast":true,"defaultFast":true,"permissionModes":["default"]}]}"#
        store.handleIncoming(.agentPatch(try JSONDecoder().decode(AgentPatch.self, from: Data(models.utf8))))
        store.pickModel(tabId: "t1", agent: .codex, model: "gpt-5-codex")
        #expect(store.tabs[0].fast == nil)
        #expect(store.isFast(for: store.tabs[0]))
        store.setFast(tabId: "t1", false)
        #expect(store.tabs[0].fast == false)
        #expect(!store.isFast(for: store.tabs[0]))
    }

    @Test func `a mode this app does not know reads as Supervised, and the agents and tabs still load`() throws {
        let store = try store()
        store.handleIncoming(try decode(#"{"type": "agents", "agents": [{"id": "claude", "name": "Claude Code", "state": "ready", "features": [], "models": [{"value": "opus", "label": "Opus", "description": "", "efforts": [], "fast": false, "permissionModes": ["plan", "default", "someday"]}]}]}"#))
        #expect(ModelChoice.modes(for: store.agent(.claude)?.model("opus")) == [.plan, .default])
        #expect(ModelChoice.modes(for: nil) == [.default, .acceptEdits, .bypassPermissions], "only a model that lists plan mode has it")
        store.handleIncoming(try decode(#"{"type": "tab.mode", "tabId": "t1", "permissionMode": "plan"}"#))
        store.handleIncoming(try decode(#"{"type": "tab.mode", "tabId": "t2", "permissionMode": "someday"}"#))
        #expect(store.tabs.prefix(2).map(\.permissionMode) == [.plan, .default])
    }

    @Test func `the hello says that this app knows plan mode`() throws {
        #expect(try OutboundMessage.hello().contains(#""plan-mode""#))
    }

    @Test func `the permission modes have the names the core uses`() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../protocol/src/index.ts").standardized
        let names = try #require(try String(contentsOf: file, encoding: .utf8).firstMatch(of: #/PERMISSION_NAMES: .*? = \{(.*?)\}/#)?.output.1)
        let core = names.matches(of: #/(\w+): "([^"]+)"/#).map { "\($0.output.1) \($0.output.2)" }
        #expect(core == PermissionMode.allCases.map { "\($0.rawValue) \($0.displayName)" })
    }

    @Test func `sendDraft keeps text and images while reconnecting and session.unsent restores before existing draft`() throws {
        let store = try store()
        let img = ImageAttachment(mediaType: "image/png", data: "YQ==")
        store.drafts["t1"] = ComposerDraft(text: "Keep me", images: [DraftImage(attachment: img)])
        store.sentForTesting = []
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(!store.canSend)
        store.sendDraft(tabId: "t1")
        #expect(store.drafts["t1"]?.text == "Keep me")
        #expect(store.drafts["t1"]?.images.map(\.attachment) == [img])
        #expect(store.sentForTesting?.isEmpty == true)

        let returned = ImageAttachment(mediaType: "image/png", data: "Yg==")
        store.handleIncoming(.sessionUnsent(tabId: "t1", text: "Unsent", images: [returned], newWorktree: false))
        #expect(store.drafts["t1"]?.text == "Unsent\n\nKeep me")
        #expect(store.drafts["t1"]?.images.map(\.attachment) == [returned, img])

        store.drafts["t2"] = nil
        store.handleIncoming(.sessionUnsent(tabId: "t2", text: "First", images: [], newWorktree: false))
        #expect(store.drafts["t2"]?.text == "First")
    }

    @Test func `editQueued moves non-task messages into the composer and refuses task messages`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        let userMsg = QueuedMessage(id: "q1", text: "Follow up")
        let taskMsg = QueuedMessage(id: "q2", text: "Task done", task: true)
        store.handleIncoming(.queue(tabId: "t1", messages: [userMsg, taskMsg], held: true))
        store.drafts["t1"] = ComposerDraft(text: "Existing")
        store.sentForTesting = []

        store.editQueued(tabId: "t1", message: taskMsg)
        #expect(store.session(for: "t1").queued.count == 2)
        #expect(store.sentForTesting?.isEmpty == true)

        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        store.editQueued(tabId: "t1", message: userMsg)
        #expect(store.session(for: "t1").queued.count == 2)
        #expect(store.drafts["t1"]?.text == "Existing")
        #expect(store.sentForTesting?.isEmpty == true)

        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.handleIncoming(.queue(tabId: "t1", messages: [userMsg, taskMsg], held: true))
        store.sentForTesting = []

        store.editQueued(tabId: "t1", message: userMsg)
        #expect(store.session(for: "t1").queued.map(\.id) == ["q2"])
        #expect(store.drafts["t1"]?.text == "Existing\n\nFollow up")
        let sent = try #require(store.sentForTesting?.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        #expect(sent["type"] as? String == "queue.remove")
        #expect(sent["id"] as? String == "q1")
    }

    @Test func `retry notice formats like the Mac and clears on item, textDelta, and status`() throws {
        #expect(RetryNotice(attempt: 2, maxRetries: 10, delayMs: 0, error: "Overloaded ").title == "Retrying (2/10)")
        #expect(RetryNotice(attempt: 2, maxRetries: nil, delayMs: 0, error: "Overloaded ").title == "Retrying (2)")
        #expect(RetryNotice(attempt: 2, maxRetries: 10, delayMs: 0, error: "Overloaded ").detail == "Overloaded")
        #expect(RetryNotice(attempt: 2, maxRetries: 10, delayMs: 250, error: "Overloaded").detail == "Overloaded Retrying in 250ms.")
        #expect(RetryNotice(attempt: 2, maxRetries: 10, delayMs: 1500, error: "Overloaded").detail == "Overloaded Retrying in 1.5s.")
        #expect(RetryNotice(attempt: 2, maxRetries: 10, delayMs: 2000, error: "Overloaded").detail == "Overloaded Retrying in 2s.")

        let store = try store()
        let retry = ThreadEvent.retry(attempt: 1, maxRetries: 3, delayMs: 1000, error: "Rate limit")
        store.handleIncoming(.sessionEvent(tabId: "t1", event: retry))
        #expect(store.session(for: "t1").retry?.title == "Retrying (1/3)")
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .textDelta(id: "a1", delta: "Hi")))
        #expect(store.session(for: "t1").retry == nil)

        store.handleIncoming(.sessionEvent(tabId: "t1", event: retry))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.text(id: "a2", text: "Ok", done: true, at: nil, interrupted: nil))))
        #expect(store.session(for: "t1").retry == nil)

        store.handleIncoming(.sessionEvent(tabId: "t1", event: retry))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: false)))
        #expect(store.session(for: "t1").retry == nil)

        store.handleIncoming(.sessionEvent(tabId: "t1", event: retry))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .thoughtDelta(id: "th1", delta: "Hmm", label: nil)))
        #expect(store.session(for: "t1").retry == nil)
    }

    @Test func `forceStop sends once only for an unresponsive agent and clears on result or idle`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.sentForTesting = []
        store.forceStop(tabId: "t1")
        #expect(store.sentForTesting?.isEmpty == true)

        store.handleIncoming(.sessionEvent(tabId: "t1", event: .stopping(since: 10, unresponsive: false)))
        store.forceStop(tabId: "t1")
        #expect(store.sentForTesting?.isEmpty == true)

        store.handleIncoming(.sessionEvent(tabId: "t1", event: .stopping(since: 10, unresponsive: true)))
        store.forceStop(tabId: "t1")
        store.forceStop(tabId: "t1")
        #expect(store.sentForTesting?.count == 1)
        #expect(store.session(for: "t1").stoppingState?.forcing == true)

        store.handleIncoming(.sessionEvent(tabId: "t1", event: .stopping(since: 10, unresponsive: true)))
        #expect(store.session(for: "t1").stoppingState?.forcing == true)

        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.result(id: "r1", durationMs: 100, isError: false, stopped: true))))
        #expect(store.session(for: "t1").stoppingState == nil)
    }

    @Test func `reopenClosedTab sends tab.reopen and tab.reopened inserts once at clamped index`() throws {
        let store = try store()
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.sentForTesting = []

        store.reopenClosedTab()
        let first = try #require(store.sentForTesting?.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        #expect(first["type"] as? String == "tab.reopen")

        store.sentForTesting = []
        let reopened = TabInfo(id: "t9", title: "Restored", project: desk, agent: .claude)
        store.handleIncoming(.tabReopened(tab: reopened, index: 99))
        #expect(store.tabs.map(\.id) == ["t1", "t2", "t3", "t9"])
        #expect(store.lastOpened?.tabId == "t9")
        let saved = try #require(store.sentForTesting?.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        #expect(saved["type"] as? String == "tabs.save")

        let previousId = store.lastOpened?.id
        store.sentForTesting = []
        store.handleIncoming(.tabReopened(tab: reopened, index: 0))
        #expect(store.tabs.map(\.id) == ["t1", "t2", "t3", "t9"])
        #expect(store.lastOpened?.id != previousId)
        #expect(store.sentForTesting?.isEmpty == true)
    }

    @Test func `normalizedAssetPath percent-decodes scheme-less and file URL paths`() {
        #expect(CometStore.normalizedAssetPath("shots/My%20Shot.png") == "shots/My Shot.png")
        #expect(CometStore.normalizedAssetPath("/tmp/My%20Shot.png") == "/tmp/My Shot.png")
        #expect(CometStore.normalizedAssetPath("file:///tmp/My%20Shot.png") == "/tmp/My Shot.png")
    }

    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let image = ImageAttachment(mediaType: "image/png", data: "YQ==")

    private func connect(_ store: CometStore, features: Set<String> = [CometProtocol.sendClientId]) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1", home: "/Users/me", features: features))
    }

    private func connected(features: Set<String> = [CometProtocol.sendClientId]) throws -> CometStore {
        let store = try store()
        store.sentForTesting = []
        connect(store, features: features)
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore, _ type: String) throws -> [[String: Any]] {
        try (store.sentForTesting ?? [])
            .map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
            .filter { $0["type"] as? String == type }
    }

    private func lastClientId(_ store: CometStore) throws -> String {
        try #require(try sent(store, "session.send").last?["clientId"] as? String)
    }

    private func user(_ text: String, images: [ImageAttachment] = [], clientId: String? = nil) -> ThreadEvent {
        .item(.user(id: "u-\(text)", text: text, images: images, at: nil, steered: nil, waiting: nil, clientId: clientId))
    }

    private let question = Question(id: "q", header: "Theme", question: "Which theme?", options: [], multiSelect: false)

    private func ask(_ requestId: String, answered: Bool? = nil) -> ThreadEvent {
        .item(.question(id: "item-\(requestId)", requestId: requestId, questions: [question], answered: answered))
    }

    private func draftAnswer(_ store: CometStore, _ requestId: String) {
        var draft = store.questionDraft(for: requestId)
        draft.setCustomText("Dark", for: question)
        store.setQuestionDraft(draft, for: requestId)
    }

    @Test func `a half-written answer stays until its question is answered or gone`() throws {
        let store = try connected()
        #expect(store.questionDraft(for: "r1") == QuestionDraft())
        for id in ["r1", "r2", "r3", "r4"] {
            store.handleIncoming(.sessionEvent(tabId: "t1", event: ask(id)))
            draftAnswer(store, id)
        }
        store.handleIncoming(.sessionEvent(tabId: "t2", event: .item(.text(id: "a", text: "Hi", done: true, at: nil, interrupted: nil))))
        #expect(store.questionDraft(for: "r1").customText(for: question) == "Dark")
        #expect(store.questionDrafts.count == 4)

        store.answerQuestion(tabId: "t1", requestId: "r1", answers: ["q": "Dark"])
        #expect(Set(store.questionDrafts.keys) == ["r2", "r3", "r4"])
        store.handleIncoming(.sessionEvent(tabId: "t1", event: ask("r2", answered: true)))
        #expect(Set(store.questionDrafts.keys) == ["r3", "r4"])
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .itemsRemove(ids: ["item-r3"])))
        #expect(Set(store.questionDrafts.keys) == ["r4"])
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [], context: nil, rows: nil))
        #expect(store.questionDrafts.isEmpty)
    }

    @Test(arguments: [true, false])
    func `a half-written answer goes with its tab`(closedHere: Bool) throws {
        let store = try connected()
        store.handleIncoming(.sessionEvent(tabId: "t1", event: ask("r1")))
        store.handleIncoming(.sessionEvent(tabId: "t2", event: ask("r2")))
        draftAnswer(store, "r1")
        draftAnswer(store, "r2")
        if closedHere {
            store.closeTab("t1")
        } else {
            store.handleIncoming(.tabs(tabs: store.tabs.filter { $0.id != "t1" }, active: "t2"))
        }
        #expect(Set(store.questionDrafts.keys) == ["r2"])
    }

    @Test func `questions come one at a time, the oldest first`() throws {
        let store = try connected()
        store.handleIncoming(.tabs(tabs: store.tabs, active: "t1"))
        for id in ["r1", "r2"] { store.handleIncoming(.sessionEvent(tabId: "t1", event: ask(id))) }
        #expect(store.session(for: "t1").pendingQuestion?.requestId == "r1")
        store.answerQuestion(tabId: "t1", requestId: "r1", answers: ["q": "Dark"])
        #expect(store.session(for: "t1").pendingQuestion?.requestId == "r2")
    }

    @Test func `a half-written answer in a background tab outlives a reconnect, until the core settles its question`() throws {
        let store = try connected()
        for id in ["r1", "r2"] {
            store.handleIncoming(.sessionEvent(tabId: "t1", event: ask(id)))
            draftAnswer(store, id)
        }
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        connect(store)
        #expect(store.session(for: "t1").pendingQuestion == nil)
        store.handleIncoming(.tabs(tabs: store.tabs, active: "t1"))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: ask("r1")))
        #expect(Set(store.questionDrafts.keys) == ["r1", "r2"])

        store.handleIncoming(.sessionEvent(tabId: "t1", event: ask("r1", answered: true)))
        #expect(Set(store.questionDrafts.keys) == ["r2"])
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [], context: nil, rows: nil))
        #expect(store.questionDrafts.isEmpty)
    }

    private func assetPaths(_ store: CometStore) throws -> [String] {
        try sent(store, "asset.get").compactMap { $0["path"] as? String }
    }

    private func asset(_ path: String, data: String?) -> IncomingMessage {
        .asset(key: AssetStore.imageKey(project: desk, path: path), mediaType: data == nil ? nil : "image/png", data: data, missing: data == nil, reqId: nil)
    }

    @Test func `images load one at a time, and one no view shows any more is skipped`() throws {
        let store = try connected()
        store.retainImageAsset(project: desk, path: "a%20b.png")
        store.retainImageAsset(project: desk, path: "b.png")
        store.retainImageAsset(project: desk, path: "c.png")
        #expect(try assetPaths(store) == ["a b.png"])
        store.releaseImageAsset(project: desk, path: "b.png")
        #expect(store.imageAssetState(project: desk, path: "a%20b.png") == .loading)
        store.handleIncoming(asset("a b.png", data: "YQ=="))
        #expect(try assetPaths(store) == ["a b.png", "c.png"])
        guard case .ready(let loaded, _) = store.imageAssetState(project: desk, path: "a%20b.png") else {
            Issue.record("expected ready state")
            return
        }
        #expect(loaded == image)

        store.markImageAssetUndecodable(project: desk, path: "a%20b.png")
        #expect(store.imageAssetState(project: desk, path: "a%20b.png") == .unavailable)
    }

    @Test func `a missing image is asked for again when the turn ends`() throws {
        let store = try connected()
        store.retainImageAsset(project: desk, path: "a.png")
        store.handleIncoming(asset("a.png", data: nil))
        #expect(store.imageAssetState(project: desk, path: "a.png") == .unavailable)
        store.sentForTesting = []
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.result(id: "r", durationMs: 1, isError: false, stopped: nil))))
        #expect(try assetPaths(store) == ["a.png"])
    }

    @Test func `an unanswered image, and one first shown while away, are asked for on the next connection`() throws {
        let store = try connected()
        store.retainImageAsset(project: desk, path: "a.png")
        store.handleIncoming(asset("a.png", data: "YQ=="))
        store.retainImageAsset(project: desk, path: "b.png")
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        if case .ready = store.imageAssetState(project: desk, path: "a.png") {} else {
            Issue.record("cached image should stay visible offline")
        }
        #expect(store.imageAssetState(project: desk, path: "b.png") == .unavailable)
        store.retainImageAsset(project: desk, path: "c.png")
        #expect(store.imageAssetState(project: desk, path: "c.png") == .unavailable)
        store.sentForTesting = []
        connect(store)
        #expect(try assetPaths(store) == ["b.png"])
        store.handleIncoming(asset("b.png", data: "YQ=="))
        #expect(try assetPaths(store) == ["b.png", "c.png"])

        let demo = CometStore(credentials: InMemoryCredentialStore())
        demo.enableDemoMode()
        #expect(demo.imageAssetState(project: desk, path: "missing.png") == .unavailable)
    }

    @Test func `optimistic mutations wait for a connection and keep local state intact`() throws {
        let store = try connected()
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .stopping(since: 10, unresponsive: true)))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.permission(id: "p1", requestId: "pr1", tool: "Bash", kind: "command", detail: "ls", reason: nil, allowSession: true, answered: false))))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: ask("qr1")))
        draftAnswer(store, "qr1")
        store.handleIncoming(.queue(tabId: "t1", messages: [QueuedMessage(id: "q1", text: "Wait")], held: true))
        let originalTabs = store.tabs

        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        store.sentForTesting = []

        store.forceStop(tabId: "t1")
        #expect(store.session(for: "t1").stoppingState?.forcing == false)

        store.answerPermission(tabId: "t1", requestId: "pr1", answer: .allow)
        #expect(store.session(for: "t1").pendingPermission != nil)

        store.answerQuestion(tabId: "t1", requestId: "qr1", answers: ["q": "Dark"])
        #expect(store.session(for: "t1").pendingQuestion != nil)
        #expect(store.questionDraft(for: "qr1").customText(for: question) == "Dark")

        store.removeQueued(tabId: "t1", id: "q1")
        #expect(store.session(for: "t1").queued.map(\.id) == ["q1"])
        #expect(store.session(for: "t1").queueHeld)

        store.pickModel(tabId: "t1", agent: .codex, model: "gpt-5-codex")
        store.setEffort(tabId: "t1", "low")
        store.setFast(tabId: "t1", true)
        store.setPermissionMode(tabId: "t1", .default)
        #expect(store.closeTab("t1") == false)
        #expect(store.closeAllTabs(inProject: desk) == false)
        #expect(store.tabs == originalTabs)
        #expect(try sent(store, "session.forceStop").isEmpty)
        #expect(try sent(store, "permission.answer").isEmpty)
        #expect(try sent(store, "question.answer").isEmpty)
        #expect(try sent(store, "queue.remove").isEmpty)
        #expect(try sent(store, "tabs.save").isEmpty)
    }

    @Test func `images exceeding 12 MB together are refused locally on send and editQueued`() throws {
        let store = try connected()
        let big = ImageAttachment(mediaType: "image/png", data: String(repeating: "A", count: 10_000_000))
        store.drafts["t1"] = ComposerDraft(text: "Draft", images: [DraftImage(attachment: big), DraftImage(attachment: big)])
        store.sentForTesting = []

        store.sendDraft(tabId: "t1")
        #expect(store.drafts["t1"]?.text == "Draft")
        #expect(store.drafts["t1"]?.images.count == 2)
        #expect(try sent(store, "session.send").isEmpty)
        #expect(store.notice?.kind == .error)
        #expect(store.notice?.message == "The message’s images are larger than 12 MB together.")

        store.dismissNotice(try #require(store.notice?.id))
        store.sendMessage(tabId: "t1", text: "Direct", images: [big, big])
        #expect(try sent(store, "session.send").isEmpty)
        #expect(store.notice?.kind == .error)

        store.dismissNotice(try #require(store.notice?.id))
        store.drafts["t1"] = ComposerDraft(text: "Existing", images: [DraftImage(attachment: big)])
        let queued = QueuedMessage(id: "q-big", text: "Queued", images: [big])
        store.handleIncoming(.queue(tabId: "t1", messages: [queued], held: false))

        store.editQueued(tabId: "t1", message: queued)
        #expect(store.session(for: "t1").queued.map(\.id) == ["q-big"])
        #expect(store.drafts["t1"]?.text == "Existing")
        #expect(store.drafts["t1"]?.images.count == 1)
        #expect(try sent(store, "queue.remove").isEmpty)
        #expect(store.notice?.kind == .error)
        #expect(store.notice?.message == "The message’s images are larger than 12 MB together.")
    }

    private func send(_ store: CometStore, _ text: String, images: [ImageAttachment] = [], tabId: String = "t1") {
        store.drafts[tabId] = ComposerDraft(text: text, images: images.map { DraftImage(attachment: $0) })
        store.sendDraft(tabId: tabId)
    }

    @Test func `a message the socket refuses goes back to its draft, once`() throws {
        let store = try connected()
        store.failNextSendForTesting = true
        send(store, "Ship it", images: [image])
        #expect(try sent(store, "session.send").isEmpty)
        #expect(store.drafts["t1"]?.text == "Ship it")
        #expect(store.drafts["t1"]?.images.map(\.attachment) == [image])
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts["t1"]?.text == "Ship it")
    }

    private var drops: [ConnectionEvent] {
        [.reconnecting(reason: "Lost"), .disconnected(reason: "Lost", revoked: false), .connecting(host: "mac")]
    }

    @Test func `messages the core never showed go back in order when the connection goes`() throws {
        for drop in drops {
            let store = try connected()
            send(store, "First", images: [image])
            send(store, "Second")
            store.drafts["t1"] = ComposerDraft(text: "Third")
            store.handleConnectionEvent(drop)
            #expect(store.drafts["t1"]?.text == "First\n\nSecond\n\nThird")
            #expect(store.drafts["t1"]?.images.map(\.attachment) == [image])
        }
    }

    @Test func `a message the core showed does not come back when the connection goes`() throws {
        let makeEchoes: (String) -> [IncomingMessage] = { cid in
            [
                .sessionEvent(tabId: "t1", event: user("Ship it", images: [image], clientId: cid)),
                .queue(tabId: "t1", messages: [QueuedMessage(id: "q", text: "Ship it", images: [image], clientId: cid)], held: false),
                .sessionHistory(tabId: "t1", items: [item("u1", "Ship it", images: [image], clientId: cid)], context: nil, rows: nil),
            ]
        }
        for index in 0..<3 {
            let store = try connected()
            send(store, "Ship it", images: [image])
            let cid = try lastClientId(store)
            store.handleIncoming(makeEchoes(cid)[index])
            store.handleConnectionEvent(.reconnecting(reason: "Lost"))
            #expect(store.drafts["t1"] == nil)
        }
    }

    @Test func `only the matching clientId in the same thread settles a send`() throws {
        let store = try connected()
        send(store, "Go")
        let first = try lastClientId(store)
        send(store, "Go")
        let second = try lastClientId(store)
        #expect(first != second)
        store.handleIncoming(.sessionEvent(tabId: "t1", event: user("Go")))
        store.handleIncoming(.sessionEvent(tabId: "t2", event: user("Go", clientId: second)))
        store.handleIncoming(.queue(tabId: "t1", messages: [QueuedMessage(id: "q", text: "Go", clientId: first)], held: false))
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts["t1"]?.text == "Go")
    }

    @Test func `a message the core returns comes back once, with its skills as tokens`() throws {
        let store = try connected()
        store.handleIncoming(.projectSkills(project: desk, skills: [.claude: [Skill(name: "pdf", description: "Reads PDFs", group: "User")]]))
        send(store, "Read it with /pdf not /tmp")
        let cid = try lastClientId(store)
        store.handleIncoming(.sessionUnsent(tabId: "t1", text: "Read it with /pdf not /tmp", images: [], newWorktree: false, clientId: cid))
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        let draft = try #require(store.drafts["t1"])
        #expect(draft.text == "Read it with /pdf not /tmp")
        #expect(draft.picked == ["/pdf"])
    }

    private func item(_ id: String, _ text: String, images: [ImageAttachment] = [], clientId: String? = nil) -> ThreadItem {
        .user(id: id, text: text, images: images, at: nil, steered: nil, waiting: nil, clientId: clientId)
    }

    private func load(_ store: CometStore, _ items: [ThreadItem]) {
        store.handleIncoming(.sessionHistory(tabId: "t1", items: items, context: nil, rows: nil))
    }

    private func reconnect(_ store: CometStore) {
        connect(store)
        store.handleIncoming(.tabs(tabs: store.tabs, active: "t1"))
    }

    private func loaded(_ items: [ThreadItem] = []) throws -> CometStore {
        let store = try connected()
        load(store, items)
        return store
    }

    @Test func `a restored message leaves the draft once the history shows the core had it`() throws {
        let store = try loaded()
        send(store, "Ship it", images: [image])
        let cid = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts["t1"]?.text == "Ship it")
        reconnect(store)
        load(store, [item("u1", "Ship it", images: [image], clientId: cid)])
        #expect(store.drafts["t1"] == nil)
    }

    @Test func `an older message with the same words does not take a restored one`() throws {
        let store = try loaded([item("old", "Go")])
        send(store, "Go")
        let cid = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(store)
        load(store, [item("old", "Go")])
        #expect(store.drafts["t1"]?.text == "Go")
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(item("mac", "Go", clientId: cid))))
        #expect(store.drafts["t1"]?.text == "Go", "the history settled it, so nothing later takes it")
    }

    @Test func `an echo that settled one send does not take its lost twin`() throws {
        let store = try loaded()
        send(store, "Go")
        let first = try lastClientId(store)
        send(store, "Go")
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(item("u1", "Go", clientId: first))))
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(store)
        load(store, [item("u1", "Go", clientId: first)])
        #expect(store.drafts["t1"]?.text == "Go")
    }

    @Test func `one queued message takes one of two restored twins, however often it comes`() throws {
        let store = try loaded()
        send(store, "Go")
        let first = try lastClientId(store)
        send(store, "Go")
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(store)
        let queue = IncomingMessage.queue(tabId: "t1", messages: [QueuedMessage(id: "q1", text: "Go", clientId: first)], held: false)
        store.handleIncoming(queue)
        store.handleIncoming(queue)
        load(store, [])
        #expect(store.drafts["t1"]?.text == "Go")
    }

    @Test func `a message sent before the history came is tracked by clientId`() throws {
        let store = try connected()
        send(store, "Go")
        let cid = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(store)
        load(store, [item("old", "Go")])
        #expect(store.drafts["t1"]?.text == "Go")

        let second = try connected()
        send(second, "Go")
        let secondCid = try lastClientId(second)
        second.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(second)
        load(second, [item("old", "Go"), item("new", "Go", clientId: secondCid)])
        #expect(second.drafts["t1"] == nil)
        #expect(cid != secondCid)
    }

    @Test func `a history without a message in flight does not settle it`() throws {
        for store in [try connected(), try loaded()] {
            send(store, "Ship it", images: [image])
            load(store, [item("old", "Earlier")])
            #expect(store.drafts["t1"] == nil)
            store.handleConnectionEvent(.reconnecting(reason: "Lost"))
            #expect(store.drafts["t1"]?.text == "Ship it")
            #expect(store.drafts["t1"]?.images.map(\.attachment) == [image])
        }
    }

    @Test func `a queued same-text twin starting a turn with a new user item id does not settle the newer send`() throws {
        let store = try loaded()
        let queue = IncomingMessage.queue(tabId: "t1", messages: [QueuedMessage(id: "q1", text: "Go", clientId: "old")], held: false)
        store.handleIncoming(queue)
        send(store, "Go")
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(item("u-from-queue", "Go", clientId: "old"))))
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts["t1"]?.text == "Go")
    }

    @Test func `an older queued message with the same words does not settle a send`() throws {
        let store = try loaded()
        let queue = IncomingMessage.queue(tabId: "t1", messages: [QueuedMessage(id: "q1", text: "Go", clientId: "old")], held: false)
        store.handleIncoming(queue)
        send(store, "Go")
        store.handleIncoming(queue)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts["t1"]?.text == "Go")
    }

    @Test func `session.unsent after a drop does not duplicate an already-restored send`() throws {
        let store = try loaded()
        send(store, "Ship it")
        let cid = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts["t1"]?.text == "Ship it")
        store.handleIncoming(.sessionUnsent(tabId: "t1", text: "Ship it", images: [], newWorktree: false, clientId: cid))
        #expect(store.drafts["t1"]?.text == "Ship it")
    }

    @Test func `an older core without send-client-id omits clientId and does not re-restore written sends`() throws {
        let store = try connected(features: [])
        store.failNextSendForTesting = true
        send(store, "Retry")
        #expect(store.drafts["t1"]?.text == "Retry")

        store.drafts["t1"] = nil
        send(store, "Sent")
        #expect(try sent(store, "session.send").last?["clientId"] == nil)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts["t1"] == nil)

        store.handleIncoming(.sessionUnsent(tabId: "t1", text: "Bounced", images: [], newWorktree: false))
        #expect(store.drafts["t1"]?.text == "Bounced")
    }

    @Test func `text typed after a restored message stays when the message goes`() throws {
        let store = try loaded()
        send(store, "Ship it")
        let cid = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        store.drafts["t1"] = ComposerDraft(text: "Ship it\n\nThen test it")
        reconnect(store)
        load(store, [item("u1", "Ship it", clientId: cid)])
        #expect(store.drafts["t1"]?.text == "Then test it")
        #expect(store.drafts["t1"]?.caret == 12)
    }

    @Test func `a restored message leaves the draft once the queue holds it`() throws {
        let store = try loaded()
        send(store, "Ship it")
        let cid = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(store)
        store.handleIncoming(.queue(tabId: "t1", messages: [QueuedMessage(id: "q1", text: "Ship it", clientId: cid)], held: false))
        #expect(store.drafts["t1"] == nil)
    }

    @Test func `restored messages all leave when the queue shows the second before the history shows the first`() throws {
        let store = try loaded()
        send(store, "First")
        let first = try lastClientId(store)
        send(store, "Second")
        let second = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(store)
        store.handleIncoming(.queue(tabId: "t1", messages: [QueuedMessage(id: "q1", text: "Second", clientId: second)], held: false))
        load(store, [item("u1", "First", clientId: first)])
        #expect(store.drafts["t1"] == nil)
    }

    @Test func `a new send ends the wait for a restored message`() throws {
        let store = try loaded()
        send(store, "Ship it")
        let first = try lastClientId(store)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        reconnect(store)
        send(store, "Something else")
        let second = try lastClientId(store)
        store.drafts["t1"] = ComposerDraft(text: "Ship it")
        load(store, [item("u1", "Ship it", clientId: first), item("u2", "Something else", clientId: second)])
        #expect(store.drafts["t1"]?.text == "Ship it")
    }

    @Test(arguments: [true, false])
    func `a message whose thread closed on the way is kept in New Thread`(returned: Bool) throws {
        let store = try connected()
        store.startNewThread(in: desk)
        store.editNewThread(ComposerDraft(text: "Later"))
        send(store, "Ship it", images: [image])
        let cid = try lastClientId(store)
        store.closeTab("t1")
        if returned {
            store.handleIncoming(.sessionUnsent(tabId: "t1", text: "Ship it", images: [image], newWorktree: false, clientId: cid))
        }
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.newThread?.message.text == "Ship it\n\nLater")
        #expect(store.newThread?.message.images.map(\.attachment) == [image])
        #expect(store.drafts["t1"] == nil)
        #expect(store.notice?.message == "That thread was closed. Your message was kept in New Thread.")
    }

    @Test func `a message whose thread closed opens a new-thread draft when there is none`() throws {
        let store = try connected()
        store.handleIncoming(.sessionUnsent(tabId: "gone", text: "Ship it", images: [], newWorktree: false))
        #expect(store.newThread?.message.text == "Ship it")
    }

    @Test func `a new thread with no socket to send on keeps its draft and opens no tab`() throws {
        let store = try connected()
        store.startNewThread(in: desk)
        store.editNewThread(ComposerDraft(text: "Go"))
        store.sentForTesting = nil
        #expect(store.sendNewThread() == nil)
        #expect(store.newThread?.message.text == "Go")
        #expect(store.tabs.map(\.id) == ["t1", "t2", "t3"])
        #expect(store.notice?.message == CometStore.unreachable)
    }

    @Test func `a thread on another branch has no part in its project's Space`() throws {
        let store = try connected()
        let tab = store.tabs[0]
        #expect(store.spaceForBranch(of: tab) == nil)
        store.spaces[desk] = Space(name: "desk", root: desk, branch: "main", upstream: nil, changes: SpaceChanges(files: 1, additions: 2, deletions: 0), pr: nil)
        #expect(store.spaceForBranch(of: tab)?.branch == "main")
        store.tabBranches["t1"] = "main"
        #expect(store.spaceForBranch(of: tab)?.branch == "main")
        store.tabBranches["t1"] = "feature"
        #expect(store.spaceForBranch(of: tab) == nil)
        #expect(store.status(for: tab) == .idle(branch: "feature", changes: nil))
    }

    private func sent(_ store: CometStore, _ texts: [String]) {
        store.handleIncoming(.sessionHistory(tabId: "t1", items: texts.enumerated().map { .user(id: "u\($0)", text: $1, images: [], at: nil, steered: nil, waiting: nil) } + [
            .selfStarted(id: "s", text: "A background command ended.", at: nil),
            .taskReport(id: "r", text: "Comet: The Codex subagent “Fix it” finished."),
        ], context: nil, rows: nil))
    }

    private func shown(_ store: CometStore, _ keys: [Bool]) -> [String] {
        keys.map { back in
            _ = store.recallPrompt(tabId: "t1", back: back)
            return store.draft(.thread("t1")).text
        }
    }

    @Test func `Up and Down walk the prompts sent in the thread, as on the Mac`() throws {
        let store = try store()
        sent(store, ["Fix it", "Add tests", "Add tests"])
        #expect(shown(store, [true, true, true, false, false]) == ["Add tests", "Fix it", "Fix it", "Add tests", ""])
        #expect(!store.recallPrompt(tabId: "t1", back: false), "past the last one, Down is the field's")
        #expect(!store.recallPrompt(tabId: "t2", back: true), "a thread with no prompts")
    }

    @Test func `a prompt never takes the place of words or an image the user added`() throws {
        let store = try store()
        sent(store, ["Fix it", "Add tests"])
        store.drafts["t1"] = ComposerDraft(text: "Draft")
        #expect(shown(store, [true]) == ["Draft"])
        store.drafts["t1"] = ComposerDraft(images: [DraftImage(attachment: ImageAttachment(mediaType: "image/png", data: "iVBORw=="))])
        #expect(shown(store, [true]) == [""])
        store.drafts["t1"] = ComposerDraft()
        #expect(shown(store, [true]) == ["Add tests"])
        store.drafts["t1"]?.text += " now"
        #expect(shown(store, [true, false]) == ["Add tests now", "Add tests now"], "typing ends the walk")
    }

    @Test func `in a prompt of several lines the arrows move the caret until its first or last line`() throws {
        let store = try store()
        sent(store, ["Fix it", "One\nTwo"])
        _ = store.recallPrompt(tabId: "t1", back: true)
        #expect(store.draft(.thread("t1")).caret == 7)
        #expect(!store.recallPrompt(tabId: "t1", back: true))
        store.drafts["t1"]?.caret = 2
        #expect(!store.recallPrompt(tabId: "t1", back: false))
        #expect(shown(store, [true]) == ["Fix it"])
    }

    @Test func `a prompt that reads as a command or a mention opens no list`() throws {
        let store = try store()
        sent(store, ["Look at @src/app.ts", "/review"])
        for _ in 0..<2 {
            _ = store.recallPrompt(tabId: "t1", back: true)
            #expect(store.draft(.thread("t1")).trigger == nil)
        }
        #expect(store.draft(.thread("t1")).tokenRanges.count == 1)
    }

    private func working(_ store: CometStore) throws {
        store.sentForTesting = []
        let mac = PairedMac(deviceId: "d", deviceName: "iPad", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: []))
        for id in ["t1", "t2"] {
            store.handleIncoming(.sessionEvent(tabId: id, event: .status(busy: true, canStop: true)))
        }
        store.sentForTesting = []
    }

    private func stops(_ store: CometStore) -> Int {
        (store.sentForTesting ?? []).count { $0.contains("session.interrupt") }
    }

    @Test func `Escape twice stops the agent, and the first press says so`() throws {
        let store = try store()
        try working(store)
        let start = ContinuousClock.now
        #expect(store.pressEscape(tabId: "t1", at: start))
        #expect(stops(store) == 0)
        #expect(store.notice?.message == "Press Esc again to stop Claude Code.")
        #expect(store.pressEscape(tabId: "t1", at: start + .seconds(1)))
        #expect(stops(store) == 1)
        #expect(store.pressEscape(tabId: "t1", at: start + .seconds(1.1)))
        #expect(stops(store) == 1, "a third press starts over")
    }

    @Test func `a second Escape that is late, or in another thread, stops nothing`() throws {
        let store = try store()
        try working(store)
        let start = ContinuousClock.now
        #expect(store.pressEscape(tabId: "t1", at: start))
        #expect(store.pressEscape(tabId: "t1", at: start + .seconds(1.5)))
        #expect(store.pressEscape(tabId: "t2", at: start + .seconds(2)))
        #expect(stops(store) == 0)
    }

    @Test func `Escape stays with the field while nothing works`() throws {
        let store = try store()
        try working(store)
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: false, canStop: false)))
        #expect(!store.pressEscape(tabId: "t1"))
        #expect(store.notice == nil)
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: false, canStop: true)))
        #expect(store.pressEscape(tabId: "t1"))
        #expect(store.notice?.message == "Press Esc again to stop the subagents.")
    }
}
