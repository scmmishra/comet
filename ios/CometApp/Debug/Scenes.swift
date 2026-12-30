#if DEBUG
import CometKit
import SwiftUI

// Launch with COMET_SCENE=<name> to open the app in a fixed state with demo data, without a Mac. COMET_SCENE_WORST=1 swaps in long strings,
// and COMET_SCENE_THEME=dracula draws it in another colour theme.
enum DebugScene: String, CaseIterable {
    case home
    case homeWithWorkspaces = "home-with-workspaces"
    case homeWorkspace = "home-workspace"
    case homeWorkspaceSearch = "home-workspace-search"
    case homeWorkspaceSearchEmpty = "home-workspace-search-empty"
    case homeSwiped = "home-swiped"
    case homeSearch = "home-search"
    case homeSearchEmpty = "home-search-empty"
    case homeSearchCollapsed = "home-search-collapsed"
    case homeSearchPastLoading = "home-search-past-loading"
    case homeSearchPastOnly = "home-search-past-only"
    case homeSearchPastFailed = "home-search-past-failed"
    case pastThreads = "past-threads"
    case pastThreadsSearch = "past-threads-search"
    case pastThreadsLoading = "past-threads-loading"
    case pastThreadsEmpty = "past-threads-empty"
    case pastThreadsFailed = "past-threads-failed"
    case pastThreadsOffline = "past-threads-offline"
    case homeSearchOffline = "home-search-offline"
    case homeFilter = "home-filter"
    case homeConnecting = "home-connecting"
    case homeReconnecting = "home-reconnecting"
    case homeDisconnected = "home-disconnected"
    case homeRevoked = "home-revoked"
    case homeEmpty = "home-empty"
    case homeToast = "home-toast"
    case homeError = "home-error"
    case firstRun = "first-run"
    case settings
    case settingsDemo = "settings-demo"
    case agents
    case agentClaude = "agent-claude"
    case agentCodex = "agent-codex"
    case agentSignedOut = "agent-signed-out"
    case projects
    case project
    case projectIcons = "project-icons"
    case mcpServers = "mcp-servers"
    case mcpServer = "mcp-server"
    case mcpServerFailed = "mcp-server-failed"
    case mcpForm = "mcp-form"
    case skills
    case skillsFailed = "skills-failed"
    case plugins
    case plugin
    case pluginSetup = "plugin-setup"
    case appearance
    case usage
    case notifications
    case notificationsOn = "notifications-on"
    case notificationsBlocked = "notifications-blocked"
    case notificationsOlder = "notifications-older"
    case workspaceIcons = "workspace-icons"
    case thread
    case threadRich = "thread-rich"
    case threadWorking = "thread-working"
    case threadSendSwipe = "thread-send-swipe"
    case threadSendArmed = "thread-send-armed"
    case threadPermission = "thread-permission"
    case threadApproveSlide = "thread-approve-slide"
    case threadApproveArmed = "thread-approve-armed"
    case threadQuestion = "thread-question"
    case threadQueued = "thread-queued"
    case threadBranch = "thread-branch"
    case threadBranchStop = "thread-branch-stop"
    case threadNewWorktree = "thread-new-worktree"
    case threadSystem = "thread-system"
    case threadChangesLong = "thread-changes-long"
    case threadScrolled = "thread-scrolled"
    case threadScrollEnd = "thread-scroll-end"
    case threadScrollEndNew = "thread-scroll-end-new"
    case threadHistoryError = "thread-history-error"
    case threadRefreshError = "thread-refresh-error"
    case threadCompacting = "thread-compacting"
    case threadCompacted = "thread-compacted"
    case threadLoading = "thread-loading"
    case threadLoadingSlow = "thread-loading-slow"
    case threadLarge = "thread-large"
    case threadPages = "thread-pages"
    case threadPagesTop = "thread-pages-top"
    case threadPagesArrive = "thread-pages-arrive"
    case threadScrollEndJump = "thread-scroll-end-jump"
    case threadEmpty = "thread-empty"
    case threadMention = "thread-mention"
    case threadMentionEmpty = "thread-mention-empty"
    case threadSkills = "thread-skills"
    case threadSkillPicked = "thread-skill-picked"
    case threadSkillPick = "thread-skill-pick"
    case threadSkillHint = "thread-skill-hint"
    case threadError = "thread-error"
    case threadFolded = "thread-folded"
    case threadFoldOpen = "thread-fold-open"
    case threadStopped = "thread-stopped"
    case threadWorkingRows = "thread-working-rows"
    case threadRunning = "thread-running"
    case threadSelfStarted = "thread-self-started"
    case threadVisual = "thread-visual"
    case threadRewind = "thread-rewind"
    case threadForked = "thread-forked"
    case threadClosedFold = "thread-closed-fold"
    case threadFind = "thread-find"
    case threadFindSteps = "thread-find-steps"
    case reviewAtFile = "review-at-file"
    case reviewComment = "review-comment"
    case composerComments = "composer-comments"
    case file
    case fileFinder = "file-finder"
    case spaceRunning = "space-running"
    case subagent
    case subagentDone = "subagent-done"
    case subagentWaiting = "subagent-waiting"
    case subagentWorktree = "subagent-worktree"
    case subagentDeep = "subagent-deep"
    case subagentEarlier = "subagent-earlier"
    case subagentLoading = "subagent-loading"
    case modelSheet = "model-sheet"
    case modelSheetCodex = "model-sheet-codex"
    case modelSheetNotReady = "model-sheet-not-ready"
    case modelSheetLong = "model-sheet-long"
    case modelSheetEfforts = "model-sheet-efforts"
    case newThread = "new-thread"
    case newThreadEmpty = "new-thread-empty"
    case newThreadWorktree = "new-thread-worktree"
    case newThreadSkills = "new-thread-skills"
    case newThreadSkillHint = "new-thread-skill-hint"
    case newThreadModel = "new-thread-model"
    case folders
    case foldersError = "folders-error"
    case macSheet = "mac-sheet"
    case macSheetDemo = "mac-sheet-demo"
    case pairScan = "pair-scan"
    case pairScanError = "pair-scan-error"
    case pairManual = "pair-manual"
    case pairConnecting = "pair-connecting"
    case pairConfirm = "pair-confirm"
    case pairFailed = "pair-failed"
    case spaceSheet = "space-sheet"
    case spaceSheetEmpty = "space-sheet-empty"
    case spaceWorktree = "space-worktree"
    case spaceTerminals = "space-terminals"
    case terminal
    case commandAdd = "command-add"
    case commandEdit = "command-edit"
    case review
    case reviewLoading = "review-loading"
    case reviewEmpty = "review-empty"
    case reviewError = "review-error"
    case threadImages = "thread-images"
    case composerImages = "composer-images"
    case imageViewer = "image-viewer"
    case ipadThread = "ipad-thread"
    case ipadNoThread = "ipad-no-thread"
    case ipadWorkspace = "ipad-workspace"
    case ipadWorkspaceSearch = "ipad-workspace-search"
    case ipadSidebarHidden = "ipad-sidebar-hidden"
    case ipadSidebarOpen = "ipad-sidebar-open"
    case ipadNewThread = "ipad-new-thread"
    case ipadStage = "ipad-stage"
    case ipadSplit = "ipad-split"
    case ipadResize = "ipad-resize"
    case ipadResizeNewThread = "ipad-resize-new-thread"
    case ipadResizeSheet = "ipad-resize-sheet"
    case ipadSpace = "ipad-space"
    case ipadSubagent = "ipad-subagent"
    case ipadModel = "ipad-model"
    case ipadModelCodex = "ipad-model-codex"
    case ipadModelNotReady = "ipad-model-not-ready"
    case ipadNewThreadModel = "ipad-new-thread-model"
    case ipadReviewPick = "ipad-review-pick"
    case ipadSpaceSwipe = "ipad-space-swipe"
    case ipadKeys = "ipad-keys"
    case ipadNoThreadKeys = "ipad-no-thread-keys"
    case ipadPastThreads = "ipad-past-threads"
    case ipadPastOpened = "ipad-past-opened"
    case ipadResizePast = "ipad-resize-past"

    static let current = ProcessInfo.processInfo.environment["COMET_SCENE"].flatMap(DebugScene.init(rawValue:))
    static let colorTheme = ProcessInfo.processInfo.environment["COMET_SCENE_THEME"].flatMap(ColorTheme.init(rawValue:))
    private static let worstCase = ProcessInfo.processInfo.environment["COMET_SCENE_WORST"] == "1"

    var thread: DemoThread? {
        switch self {
        case .thread, .threadError, .threadMention, .threadMentionEmpty, .threadSkills, .threadSkillPicked, .threadSkillPick, .modelSheet, .modelSheetCodex, .modelSheetNotReady, .modelSheetLong, .modelSheetEfforts,
             .spaceSheet, .review, .reviewLoading, .reviewEmpty, .reviewError, .threadImages, .composerImages, .imageViewer, .threadScrollEnd, .threadScrollEndNew, .threadRefreshError,
             .ipadResize, .ipadResizeSheet, .ipadModel, .ipadModelCodex, .ipadModelNotReady, .ipadReviewPick, .ipadKeys, .threadVisual, .threadRewind, .threadForked, .threadClosedFold, .threadFind, .threadFindSteps, .reviewAtFile, .reviewComment, .composerComments, .file, .fileFinder, .threadBranch, .spaceWorktree, .spaceTerminals, .terminal, .commandAdd, .commandEdit:
            .conversation
        case .threadRich: .rich
        case .threadWorking, .threadBranchStop, .threadSendSwipe, .threadSendArmed, .ipadThread, .ipadSidebarHidden, .ipadSidebarOpen, .ipadStage, .ipadSpace, .ipadSpaceSwipe,
             .ipadPastThreads, .ipadPastOpened, .ipadResizePast: .working
        case .threadPermission, .threadApproveSlide, .threadApproveArmed: .permission
        case .threadQuestion: .question
        case .threadQueued: .queued
        case .threadSystem: .system
        case .threadChangesLong, .threadScrolled, .threadSkillHint: .changesLong
        case .threadCompacting: .compacting
        case .threadCompacted: .compacted
        case .threadLoading, .threadLoadingSlow, .threadLarge, .threadHistoryError, .threadPages, .threadPagesTop, .threadPagesArrive, .threadScrollEndJump: .loading
        case .threadEmpty, .threadNewWorktree: .empty
        case .threadFolded: .folded
        case .threadFoldOpen: .foldOpen
        case .threadStopped: .stopped
        case .threadWorkingRows: .workingRows
        case .threadRunning, .spaceRunning, .subagent, .subagentDone, .subagentWaiting, .subagentWorktree, .subagentDeep, .subagentEarlier, .subagentLoading, .ipadSubagent: .running
        case .threadSelfStarted: .selfStarted
        default: nil
        }
    }

    // The tab the scene opens. The empty Space sheet opens on a demo tab whose project has no changes, commands or pull
    // request.
    var tabId: String? {
        self == .spaceSheetEmpty ? "labels" : thread?.tabId
    }

    var review: ReviewScope? {
        switch self {
        case .review, .reviewLoading, .reviewEmpty, .reviewError, .reviewAtFile, .reviewComment, .ipadResize, .ipadReviewPick: .git
        default: nil
        }
    }

    // The review opens the comment sheet on a line of its first file.
    var commentsOnReview: Bool { self == .reviewComment }

    var reviewPath: String? { self == .reviewAtFile ? "native/src/scenes.rs" : nil }

    var file: FileReference? {
        self == .file ? FileReference(path: "ios/CometApp/Views/TabsHomeView.swift", line: 12) : nil
    }

    var openTerminal: TerminalReference? {
        self == .terminal ? DebugScene.shells.first : nil
    }

    private static let shells = [TerminalReference(id: "command-test", title: "Terminal", isCommand: false), TerminalReference(id: "s2", title: "Terminal 2", isCommand: false)]

    var subagent: String? {
        switch self {
        case .subagent: DemoThread.runningSubagent
        case .subagentDone: DemoThread.doneSubagent
        case .subagentWaiting: DemoThread.waitingSubagent
        case .subagentWorktree: DemoThread.worktreeSubagent
        case .subagentDeep: DemoThread.deepSubagent
        case .subagentEarlier, .subagentLoading: DemoThread.earlierSubagent
        default: nil
        }
    }

    var gallery: ImageGallery? {
        self == .imageViewer ? ImageGallery(id: Self.imagesItem, images: SampleImages.all(worstCase: Self.worstCase), index: 0) : nil
    }

    private static let imagesItem = "u1"
    private static let demoProject = "/Users/shivam/scmmishra/desk"

    var sheet: ActiveSheet? {
        let tabId = DemoThread.conversation.tabId
        return switch self {
        case .settings, .settingsDemo: .settings()
        case .agents: .settings(page: .agents)
        case .agentClaude: .settings(page: .agent(.claude))
        case .agentCodex: .settings(page: .agent(.codex))
        case .agentSignedOut: .settings(page: .agent(.antigravity))
        case .projects: .settings(page: .projects)
        case .mcpServers, .mcpForm: .settings(page: .mcpServers)
        case .plugins: .settings(page: .plugins)
        case .plugin: .settings(page: .plugin("linear"))
        case .pluginSetup: .settings(page: .plugin("sentry"))
        case .skills, .skillsFailed: .settings(page: .skills)
        case .mcpServer: .settings(page: .mcpServer("linear"))
        case .mcpServerFailed: .settings(page: .mcpServer("postgres"))
        case .project, .projectIcons: .settings(page: .project(Self.demoProject))
        case .appearance: .settings(page: .appearance)
        case .usage: .settings(page: .usage)
        case .notifications, .notificationsOn, .notificationsBlocked, .notificationsOlder: .settings(page: .notifications)
        case .workspaceIcons: .settings(page: .workspaces)
        case .modelSheet, .modelSheetLong, .modelSheetEfforts, .ipadResizeSheet: .model(tabId: tabId)
        case .modelSheetCodex: .model(tabId: tabId, agent: .codex)
        case .modelSheetNotReady: .model(tabId: tabId, agent: .antigravity)
        case .newThreadModel: .newThreadModel(agent: .codex)
        case .threadRewind: .rewind(tabId: tabId, messageId: "u1")
        case .folders, .foldersError: .folders
        case .fileFinder: .files(tabId: tabId)
        case .macSheet, .macSheetDemo: .mac
        case .spaceSheet, .spaceRunning, .spaceWorktree, .spaceTerminals, .commandAdd, .commandEdit: .space(tabId: tabId)
        case .spaceSheetEmpty: .space(tabId: "labels")
        case .pairManual, .pairConnecting, .pairConfirm, .pairFailed: .pairing
        default: nil
        }
    }

    var notificationsStatus: NotificationsStatus? {
        switch self {
        case .notifications: .off
        case .notificationsOn: .on
        case .notificationsBlocked: .blocked
        case .notificationsOlder: .olderMac
        default: nil
        }
    }

    var composing: Bool {
        switch self {
        case .newThread, .newThreadWorktree, .newThreadEmpty, .newThreadSkills, .newThreadSkillHint, .newThreadModel, .folders, .foldersError, .ipadNewThread, .ipadResizeNewThread,
             .ipadNewThreadModel: true
        default: false
        }
    }

    var focusesComposer: Bool {
        switch self {
        case .threadMention, .threadMentionEmpty, .threadSkills, .threadSkillPicked, .threadSkillPick, .threadSkillHint, .composerImages, .ipadKeys: true
        default: false
        }
    }

    // How far up the Send button is held, as a finger would hold it mid-swipe.
    var sendSwipe: Double? {
        switch self {
        case .threadSendSwipe: 26
        case .threadSendArmed: 62
        default: nil
        }
    }

    // How far along the slide that approves is held, as a finger would hold it.
    var approveSlide: Double? {
        switch self {
        case .threadApproveSlide: 130
        case .threadApproveArmed: 280
        default: nil
        }
    }

    // A thread that has loaded for longer than the loading view waits before it shows the spinner.
    var loadsSlowly: Bool { self == .threadLoadingSlow }

    @MainActor
    func play(on store: CometStore) async {
        if self == .threadSkillPick, let tabId { await pickCompact(on: store, tabId: tabId) }
        if self == .threadForked, let tabId { store.forkThread(tabId: tabId) }
        if self == .threadLarge || self == .threadScrollEndJump, let tabId { await LargeThread.play(on: store, tabId: tabId) }
        if self == .threadPages || self == .threadPagesTop, let tabId { await LargeThread.firstPage(on: store, tabId: tabId) }
        if self == .threadPagesArrive, let tabId {
            await LargeThread.firstPage(on: store, tabId: tabId)
            try? await Task.sleep(for: .seconds(3))
            await LargeThread.olderPages(on: store, tabId: tabId, every: .seconds(2))
        }
        // The search goes back a match at a time, as ⇧⌘G does, and then its bar closes.
        if self == .threadFindSteps {
            for _ in 1..<(Self.worstCase ? 5 : 4) {
                try? await Task.sleep(for: .seconds(4))
                store.finder.step(forward: false)
            }
            try? await Task.sleep(for: .seconds(4))
            store.finder.close()
        }
        if self == .threadScrollEndNew, let tabId {
            try? await Task.sleep(for: .seconds(1))
            store.handleIncoming(.sessionEvent(tabId: tabId, event: .item(.text(id: "new", text: "The tests pass now.", done: true, at: nil, interrupted: nil))))
        }
    }

    // Opens the thread away from its end, so it runs under the header and under the composer.
    var scrolledTo: ScrollPosition? {
        switch self {
        case .threadScrolled: ScrollPosition(y: 420)
        case .threadScrollEnd, .threadScrollEndNew, .threadScrollEndJump, .threadForked: ScrollPosition(y: 0)
        // The top of the first page, where the older pages are still coming.
        case .threadPagesTop: ScrollPosition(edge: .top)
        // The older pages come while the user reads a line of the first page, so they land above it.
        case .threadPagesArrive: ScrollPosition(id: "u-210", anchor: .top)
        default: nil
        }
    }

    // When the jump runs the scroll-to-end button's action.
    var jumpToEnd: Duration? { self == .threadScrollEndJump ? .seconds(4) : nil }

    var swipedThreadId: String? { self == .homeSwiped ? "plan" : nil }

    @MainActor
    func collapsedProjects(in store: CometStore) -> Set<String> { self == .homeSearchCollapsed ? Set(store.tabs.map(\.project)) : [] }

    var hidesSidebar: Bool { self == .ipadSidebarHidden }

    // Past threads of the first project in the list: in a sheet on the phone layout, over the sidebar's list in the
    // wide one.
    var showsPastThreads: Bool {
        switch self {
        case .pastThreads, .pastThreadsSearch, .pastThreadsLoading, .pastThreadsEmpty, .pastThreadsFailed, .pastThreadsOffline, .ipadPastThreads, .ipadPastOpened,
             .ipadResizePast: true
        default: false
        }
    }

    // Home opens on the first workspace's page.
    var showsWorkspace: Bool {
        switch self {
        case .homeWorkspace, .homeWorkspaceSearch, .homeWorkspaceSearchEmpty, .ipadWorkspace, .ipadWorkspaceSearch: true
        default: false
        }
    }

    private var opensWorkspaces: Bool { showsWorkspace || self == .homeWithWorkspaces || self == .workspaceIcons }

    // What the workspace's page is searched for.
    var pageQuery: String? {
        switch self {
        case .homeWorkspaceSearch, .ipadWorkspaceSearch: "maya"
        case .homeWorkspaceSearchEmpty: "zebra"
        default: nil
        }
    }

    var pastQuery: String? { self == .pastThreadsSearch ? "th" : nil }

    // A tap on the second past thread after a second, through the path a tap takes.
    var opensPastThread: Bool { self == .ipadPastOpened }

    private var demoPastThreads: DemoPastThreads {
        switch self {
        case .homeSearchPastLoading, .pastThreadsLoading: .loading
        case .pastThreadsEmpty: .empty
        case .homeSearchPastFailed, .pastThreadsFailed: .failed
        default: .listed
        }
    }

    // Slides the sidebar over the thread, where the window is too narrow to dock it, as in portrait.
    var slidesSidebarOver: Bool { self == .ipadSidebarOpen }

    // Space details in the wide layout: a third column in landscape, a panel over the thread in portrait.
    var showsSpace: Bool { self == .ipadSpace || self == .ipadSubagent || self == .ipadSpaceSwipe }

    // How far a finger holds Space details to the right, mid-swipe.
    var heldSpaceSwipe: Double? { self == .ipadSpaceSwipe ? 120 : nil }

    // Draws the keys a hardware keyboard has. Every other scene draws as with no hardware keyboard.
    var hasHardwareKeyboard: Bool { self == .ipadKeys || self == .ipadNoThreadKeys }

    // The subagent whose steps open in a popover beside its row in Space details.
    var subagentPopover: String? { self == .ipadSubagent ? DemoThread.runningSubagent : nil }

    // The model choices open in a popover on the composer's chip, on the agent given.
    var opensModelPopover: Bool {
        switch self {
        case .ipadModel, .ipadModelCodex, .ipadModelNotReady, .ipadNewThreadModel: true
        default: false
        }
    }

    var modelAgent: AgentId? {
        switch self {
        case .ipadModelCodex, .ipadNewThreadModel: .codex
        case .ipadModelNotReady: .antigravity
        default: nil
        }
    }

    var picksFoldedReviewFile: Bool { self == .ipadReviewPick }

    var scanning: Bool { self == .pairScan || self == .pairScanError }

    var scanNotice: QRScannerView.Notice? { self == .pairScanError ? .notComet : nil }

    private var demoReview: DemoReview {
        switch self {
        case .reviewLoading: .loading
        case .reviewEmpty: .empty
        case .reviewError: .failed
        default: .changes
        }
    }

    private var models: DemoModels {
        switch self {
        case .modelSheetLong: .long
        case .modelSheetEfforts: .manyEfforts
        default: .standard
        }
    }

    @MainActor
    func makeStore() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        func pick(_ normal: String, _ worst: String) -> String { Self.worstCase ? worst : normal }
        guard self != .firstRun else { return store }
        store.enableDemoMode(
            worstCase: Self.worstCase, thread: thread, models: models, review: demoReview, pastThreads: demoPastThreads,
            shown: self == .settingsDemo || self == .macSheetDemo, plugins: opensWorkspaces
        )
        let mac = store.connectionState.pairedMac
        let tabId = DemoThread.conversation.tabId
        switch self {
        case .homeSearch, .homeSearchCollapsed, .homeSearchPastLoading, .homeSearchPastFailed:
            store.searchQuery = "ios"
        case .homeSearchOffline:
            store.searchQuery = "ios"
            if let mac { store.connectionState = .disconnected(mac, reason: "The network connection was lost.") }
        case .pastThreadsOffline:
            if let mac { store.connectionState = .disconnected(mac, reason: "The network connection was lost.") }
        case .homeSearchPastOnly:
            store.searchQuery = "mo"
        case .homeSearchEmpty:
            store.searchQuery = "zebra"
        case .homeFilter:
            store.filterMode = .needsApproval
        case .homeConnecting:
            if let mac { store.connectionState = .connectingToMac(mac) }
        case .homeReconnecting:
            if let mac { store.connectionState = .reconnecting(mac, reason: "The network connection was lost.") }
        case .homeDisconnected:
            if let mac { store.connectionState = .disconnected(mac, reason: "The network connection was lost.") }
        case .homeRevoked:
            store.connectionState = .revoked(macName: mac?.hostname, reason: "Device access was removed on the Mac.")
        case .homeEmpty:
            for tab in store.tabs { store.closeTab(tab.id) }
        case .homeToast:
            store.handleIncoming(.notice(message: "Updated the skills"))
        case .homeError, .threadError:
            store.handleIncoming(.error(message: pick(
                "Plugin “linear” failed to load.",
                "Plugin “linear” failed to load: Cannot find module '@linear/sdk' imported from ~/.comet/plugins/linear/index.tsx"
            ), detail: nil, reqId: nil))
        case .skillsFailed:
            store.handleIncoming(.skills([], problem: "Comet manages skills with `npx skills`. Install Node.js, then try again."))
        case .mcpForm:
            if let server = store.mcpServer("github") { store.editMcpServer(server) }
        case .projectIcons:
            let icons = ["favicon.png", "assets/logo.svg", "ios/icon.png"]
            store.findIcons(in: Self.demoProject)
            store.handleIncoming(.projectIcons(project: Self.demoProject, icons: icons))
            for (path, image) in zip([icons[0], icons[2]], SampleImages.all(worstCase: true).dropFirst(2)) {
                store.handleIncoming(.asset(key: AssetStore.key(.projectIcon, project: Self.demoProject, path: path), mediaType: image.mediaType, data: image.data, missing: false, reqId: nil))
            }
            store.saveProject(Self.demoProject, icon: .set(icons[0]))
        case .threadMention:
            store.drafts[tabId] = ComposerDraft(text: "Fix the swipe in @tabs")
        case .threadMentionEmpty:
            let picked = ComposerDraft.mention("native/src/tabs.rs")
            store.drafts[tabId] = ComposerDraft(text: "Then check \(picked) and @zebra", picked: [picked])
        case .threadSkills:
            store.drafts[tabId] = ComposerDraft(text: "/")
        case .ipadKeys:
            var draft = ComposerDraft(text: "/")
            draft.moveSelection(by: 1, among: 3)
            store.drafts[tabId] = draft
        case .threadSkillPick:
            store.drafts[tabId] = ComposerDraft(text: "/com")
        case .threadSkillHint:
            store.drafts[tabId] = Self.pickedCompact(after: pick("", "Keep the failing test names and the review notes, then run "))
        case .threadSkillPicked:
            store.drafts[tabId] = ComposerDraft(text: "/code-review ", picked: ["/code-review"])
        case .threadSendSwipe, .threadSendArmed:
            store.drafts[tabId] = ComposerDraft(text: "Also check light mode")
        case .threadBranch, .threadBranchStop:
            let branch = pick("comet/swipe-close", "shivam/fix/run-the-login-tests-on-safari-with-the-new-retry-9f8e7d6c")
            store.handleIncoming(.threadBranch(tabId: tabId, branch: branch))
            store.drafts[tabId] = ComposerDraft(text: "Also check light mode")
        case .newThread, .ipadNewThread, .ipadResizeNewThread, .ipadNewThreadModel:
            store.startNewThread()
            store.editNewThread(ComposerDraft(text: pick(
                "Add image support to the iOS thread",
                "Add image support to the iOS thread, and make sure the images sent from the desktop show up on the phone too, including pasted screenshots"
            )))
        case .newThreadWorktree:
            store.startNewThread()
            store.setNewThreadWorktree(true)
            store.editNewThread(ComposerDraft(text: "Add image support to the iOS thread"))
        case .threadNewWorktree:
            if let tabId = self.tabId {
                store.handleIncoming(.worktreeWaitEnded(tabId: tabId, again: true))
                store.drafts[tabId] = ComposerDraft(text: "Add image support to the iOS thread")
            }
        case .spaceWorktree:
            let main = store.tabs.first { $0.id == tabId }?.project ?? "", folder = pick("swipe-close", "run-the-login-tests-on-safari-with-the-new-retry-9f8e7d6c")
            Self.receive("""
            {"type": "project", "project": "\(main)", "part": "space", "value": {"name": "\(folder)", "root": "\(store.macHome)/.comet/worktrees/desk/\(folder)",
              "branch": "comet/\(folder)", "worktree": {"main": "\(main)"}, "changes": {"files": 2, "additions": 12, "deletions": 3}}}
            """, on: store)
        case .commandAdd, .commandEdit:
            guard let project = store.tabs.first(where: { $0.id == tabId })?.project else { break }
            if self == .commandEdit, let entry = store.commandEntries(project: project).last {
                store.editCommands(entry, project: project)
                store.commandDraft?.addProcess()
            } else {
                store.addCommand(project: project)
            }
        case .spaceTerminals:
            if let index = store.tabs.firstIndex(where: { $0.id == tabId }) {
                store.tabs[index].terminals = Self.shells.map { .object(["id": .string($0.id), "title": .string($0.title)]) }
            }
        case .newThreadSkills:
            store.startNewThread()
            store.editNewThread(ComposerDraft(text: "/"))
        case .newThreadSkillHint:
            store.startNewThread()
            store.editNewThread(Self.pickedCompact(after: pick("", "Keep the failing test names and the review notes, then run ")))
        case .newThreadEmpty:
            store.recentProjects = []
            store.startNewThread()
            store.editNewThread(ComposerDraft(text: "Add image support"))
        case .newThreadModel, .folders:
            store.startNewThread()
        case .foldersError:
            store.startNewThread()
            store.chooseNewThreadProject("\(store.macHome)/Library/Mail")
        case .macSheet, .macSheetDemo:
            store.coreVersion = "0.0.1"
        case .pairScan, .pairScanError, .pairManual:
            store.connectionState = .unpaired
        case .pairConnecting:
            store.connectionState = .connecting(host: pick("shivams-laptop.tail1a2b.ts.net", "shivams-extraordinarily-long-macbook-pro-name.tail1a2b3c4d.ts.net"))
        case .pairConfirm:
            store.connectionState = .pairingPending(confirmCode: "482 913", hostname: mac?.hostname ?? "your Mac")
        case .pairFailed:
            store.connectionState = .pairingFailed(reason: pick(
                "The Mac declined this device.",
                "The pairing code has expired or was already used. Make a new code in Comet → Settings → Devices on your Mac, then try again."
            ))
        case .threadImages, .imageViewer:
            let images = SampleImages.all(worstCase: Self.worstCase)
            store.sessions[tabId]?.items[0] = .user(
                id: Self.imagesItem, text: "The swipe on home is broken. See the two Close buttons.", images: images, at: nil, steered: nil, waiting: nil
            )
        case .composerImages:
            let images = SampleImages.all(worstCase: Self.worstCase).map { DraftImage(attachment: $0) }
            store.drafts[tabId] = ComposerDraft(text: "Same bug here, see the header", images: images)
        case .threadScrollEnd, .threadScrollEndNew:
            // Earlier turns, so the thread opens more than two screens above its end.
            let earlier = (1...16).flatMap { turn -> [ThreadItem] in [
                .user(id: "early-u\(turn)", text: "Check step \(turn) of the plan.", images: [], at: nil, steered: nil, waiting: nil),
                .text(id: "early-a\(turn)", text: "Step \(turn) is done. The tests pass, and the screen matches the mock in light and dark.", done: true, at: nil, interrupted: nil),
            ] }
            store.sessions[tabId]?.items.insert(contentsOf: earlier, at: 0)
            store.sessions[tabId]?.rows?.insert(contentsOf: earlier.map { .item(id: $0.id) }, at: 0)
        case .threadVisual:
            let visuals: [ThreadItem] = [
                .visual(id: "visual-chart", title: "Test time by week", parts: [.markdown("""
                    ```mermaid
                    xychart-beta
                        x-axis ["W1", "W2", "W3", "W4"]
                        y-axis "Seconds"
                        bar "Core" [42, 38, 31, 29]
                        line "iOS" [12, 14, 11, 10]
                    ```
                    """)]),
                .visual(id: "visual-flow", title: "How a message reaches the agent", parts: [.markdown("""
                    ```mermaid
                    flowchart LR
                        Phone[iPhone] -->|Tailscale| Core[Comet core]
                        Core --> Claude[Claude Code]
                        Core --> Codex
                        Core -.-> Mac[Mac app]
                    ```
                    """)]),
                .visual(id: "visual-table", title: nil, parts: [
                    .markdown("| Suite | Tests | Time |\n| :-- | --: | --: |\n| Core | 1909 | 29 s |\n| CometKit | 278 | 11 s |"),
                    .actions(["Run the tests again", "Show the slowest tests"]),
                ]),
                .visual(id: "visual-broken", title: nil, parts: [.markdown("```mermaid\npie title Not drawn\n    \"A\" : 1\n```")]),
            ]
            store.sessions[tabId]?.items.append(contentsOf: visuals)
            store.sessions[tabId]?.rows?.append(contentsOf: visuals.map { .item(id: $0.id) })
        case .reviewComment, .composerComments:
            store.requestReview(tabId: tabId, scope: .git)
            for (line, text) in [(3, pick("Name it closeRow", "Name it closeRow, and close only the row that was swiped, not every row of the card")), (1, "Keep this")] {
                if let file = store.reviews[tabId]?.files.first, let comment = DiffComment(on: DiffSelection(line: line), of: file.hunks[0], path: file.path, text: text) {
                    store.addComment(comment, tabId: tabId)
                }
            }
        case .threadClosedFold:
            store.sessions[tabId]?.open = [:]
        case .threadFind:
            store.finder.open(tabId)
            store.finder.query = pick("close", "a search with no match in the thread, longer than the bar")
        case .threadFindSteps:
            // A closed fold, far above the end, with a match in a thought, in an output and in a line the edit holds back.
            func lines(_ count: Int, _ last: String) -> String { ((1..<count).map { "step \($0) is done" } + [last]).joined(separator: "\n") }
            let steps: [ThreadItem] = [
                .thinking(id: "find-th", text: "The row draws twice.\nSo the flicker comes from the card.", kind: "thought", label: "The row draws twice."),
                .tool(id: "find-t", name: "Bash", summary: "swift test", file: nil, edits: nil, result: ToolResult(output: lines(30, pick("1 flicker", "\(String(repeating: "a long line of output, ", count: 12))1 flicker")), isError: false), kind: "command", label: "Ran swift test"),
                .tool(id: "find-e", name: "Write", summary: "notes.txt", file: "notes.txt", edits: [TextEditItem(before: "", after: lines(24, "no more flicker"))], result: ToolResult(output: "", isError: false), kind: "edit", label: "Edited notes.txt"),
            ]
            let paths = (1...7).map { "ios/CometApp/Views/Row\($0).swift" } + [pick("ios/Flicker.swift", "ios/flicker/\(String(repeating: "deeply/nested/", count: 12))Flicker.swift")]
            let card = ThreadItem.changes(id: "find-c", files: paths.map { ChangedFileSummary(path: $0, status: "modified", additions: 4, deletions: 1) })
            let later = (1...16).map { ThreadItem.text(id: "find-a\($0)", text: "Step \($0) is done. The tests pass, and the screen matches the mock in light and dark.", done: true, at: nil, interrupted: nil) }
            store.sessions[tabId]?.items.insert(contentsOf: steps + [card] + later, at: 0)
            store.sessions[tabId]?.rows?.insert(contentsOf: [
                .fold(id: "fold:find", rows: [.group(id: "group:find-th", steps: steps.map(\.id), live: false, summary: "Ran a command and changed a file", kind: "other")], durationMs: nil, stopped: false),
                .item(id: card.id),
            ] + later.map { .item(id: $0.id) }, at: 0)
            store.finder.open(tabId)
            store.finder.query = "flicker"
        case .threadRewind:
            store.sessions[tabId]?.background = [BackgroundCommand(id: "b1", label: pick("bun run dev", "bun run dev --filter @comet/website --port 4321 --host 0.0.0.0"), startedAt: 0)]
        case .subagentLoading:
            store.sessions.mutate(tabId) { s in
                for index in s.earlierSubagents.indices { (s.earlierSubagents[index].prompt, s.earlierSubagents[index].items) = (nil, nil) }
            }
        case .threadHistoryError:
            store.sessions[tabId]?.historyError = "This thread is too large to load on this device."
        case .threadRefreshError:
            store.sessions[tabId]?.history = .stale
            store.sessions[tabId]?.historyError = "Comet could not read this thread from your Mac."
        case .agents, .agentClaude, .agentCodex, .agentSignedOut, .projects, .project, .mcpServers, .mcpServer, .mcpServerFailed, .skills, .plugins, .plugin, .pluginSetup, .home, .homeWithWorkspaces, .homeWorkspace, .homeWorkspaceSearch, .homeWorkspaceSearchEmpty, .ipadWorkspace, .ipadWorkspaceSearch, .homeSwiped, .firstRun, .settings, .settingsDemo, .appearance, .usage, .notifications, .notificationsOn, .notificationsBlocked, .notificationsOlder, .workspaceIcons, .thread, .threadRich, .threadWorking, .threadPermission, .threadApproveSlide, .threadApproveArmed, .threadQuestion,
             .threadQueued, .threadSystem, .threadChangesLong, .threadScrolled, .threadFolded, .threadFoldOpen, .threadStopped, .threadWorkingRows, .threadRunning, .threadSelfStarted, .threadForked, .reviewAtFile, .file, .fileFinder, .terminal, .spaceRunning, .subagent, .subagentDone, .subagentWaiting, .subagentWorktree, .subagentDeep, .subagentEarlier, .threadCompacting, .threadCompacted, .threadLoading, .threadLoadingSlow, .threadLarge, .threadPages, .threadPagesTop, .threadPagesArrive, .threadScrollEndJump, .threadEmpty, .modelSheet,
             .modelSheetCodex, .modelSheetNotReady, .modelSheetLong, .modelSheetEfforts, .spaceSheet, .spaceSheetEmpty,
             .review, .reviewLoading, .reviewEmpty, .reviewError, .ipadThread, .ipadNoThread, .ipadSidebarHidden, .ipadSidebarOpen, .ipadStage, .ipadSplit, .ipadResize, .ipadResizeSheet,
             .ipadSpace, .ipadSubagent, .ipadModel, .ipadModelCodex, .ipadModelNotReady, .ipadReviewPick, .ipadSpaceSwipe, .ipadNoThreadKeys,
             .pastThreads, .pastThreadsSearch, .pastThreadsLoading, .pastThreadsEmpty, .pastThreadsFailed, .ipadPastThreads, .ipadPastOpened, .ipadResizePast:
            break
        }
        return store
    }

    // The windows the scene is drawn in, in landscape, one after another. Stage Manager and Split View give a window
    // narrower than the screen. The resize scenes go to Split View's width and back, as a drag of its divider would.
    var windows: [CGSize] {
        let split = CGSize(width: 592, height: SceneCanvas.landscape.height)
        return switch self {
        case .ipadStage: [CGSize(width: 880, height: 740)]
        case .ipadSplit: [split]
        case .ipadResize, .ipadResizeNewThread, .ipadResizeSheet, .ipadResizePast: [SceneCanvas.landscape, split, SceneCanvas.landscape]
        default: []
        }
    }

    @MainActor
    private static func receive(_ json: String, on store: CometStore) {
        do { store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))) } catch { preconditionFailure("The scene's message does not decode: \(error)") }
    }

    // `/compact` just picked, so its argument hint shows after it. The worst case puts it at the end of a wrapped line.
    private static func pickedCompact(after text: String) -> ComposerDraft {
        ComposerDraft(text: "\(text)/compact ", picked: ["/compact"])
    }

    // A tap on the compact row of the list `/com` opens, through the same pick the row runs.
    @MainActor
    private func pickCompact(on store: CometStore, tabId: String) async {
        try? await Task.sleep(for: .seconds(4))
        guard let tab = store.tabs.first(where: { $0.id == tabId }), let trigger = store.draft(.thread(tabId)).trigger else { return }
        let sections = store.commandSections(project: tab.project, agent: tab.agent, commands: CometCommand.allCases, trigger: trigger)
        guard let compact = sections.flatMap(\.commands).first(where: { $0.name == "compact" }) else { return }
        ComposerDock(store: store, tab: tab, focused: .constant(true), openModel: ModelOpener(wide: false, popover: .constant(false)) {}).triggers.pick(compact)
    }
}

// A simulator in iPadOS's windowed mode refuses a change of orientation. With COMET_SCENE_LANDSCAPE=1, or for a scene
// with windows, the app lays itself out at the landscape size of an 11-inch iPad and is drawn smaller, in the middle
// of the screen. It overlaps no system bar there, so it has no status bar and no safe area insets.
struct SceneCanvas: ViewModifier {
    nonisolated static let landscape = CGSize(width: 1180, height: 820)
    private static let windowRadius: CGFloat = 22
    // Split View gives each app at about half the screen a compact width.
    private static let compactWidth: CGFloat = 600
    private static let windowTime: Duration = .seconds(5)

    let scene: DebugScene?
    @State private var step = 0

    func body(content: Content) -> some View {
        if let scene, !scene.windows.isEmpty || ProcessInfo.processInfo.environment["COMET_SCENE_LANDSCAPE"] == "1" {
            let window = scene.windows.isEmpty ? Self.landscape : scene.windows[step]
            GeometryReader { proxy in
                let scale = proxy.size.width / Self.landscape.width
                content
                    .environment(\.horizontalSizeClass, window.width < Self.compactWidth ? .compact : .regular)
                    .frame(width: window.width, height: window.height)
                    .clipShape(RoundedRectangle(cornerRadius: window == Self.landscape ? 0 : Self.windowRadius, style: .continuous))
                    .frame(width: Self.landscape.width, height: Self.landscape.height, alignment: window.height == Self.landscape.height ? .leading : .center)
                    .background(Color.gray.opacity(0.25))
                    .scaleEffect(scale, anchor: .topLeading)
                    .frame(width: proxy.size.width, height: Self.landscape.height * scale, alignment: .topLeading)
                    .frame(maxHeight: .infinity)
            }
            .background(.black)
            .persistentSystemOverlays(.hidden)
            .task {
                for next in scene.windows.indices.dropFirst() {
                    try? await Task.sleep(for: Self.windowTime)
                    step = next
                }
            }
        } else {
            content
        }
    }
}
#endif
