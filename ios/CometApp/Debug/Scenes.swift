#if DEBUG
import CometKit
import Foundation

// Launch with COMET_SCENE=<name> to open the app in a fixed state with demo data, without a Mac. COMET_SCENE_WORST=1 swaps in long strings.
enum DebugScene: String, CaseIterable {
    case home
    case homeSwiped = "home-swiped"
    case homeSearch = "home-search"
    case homeSearchEmpty = "home-search-empty"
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
    case appearance
    case thread
    case threadRich = "thread-rich"
    case threadWorking = "thread-working"
    case threadPermission = "thread-permission"
    case threadQuestion = "thread-question"
    case threadQueued = "thread-queued"
    case threadSystem = "thread-system"
    case threadChangesLong = "thread-changes-long"
    case threadScrolled = "thread-scrolled"
    case threadHistoryError = "thread-history-error"
    case threadCompacting = "thread-compacting"
    case threadCompacted = "thread-compacted"
    case threadLoading = "thread-loading"
    case threadEmpty = "thread-empty"
    case threadMention = "thread-mention"
    case threadMentionEmpty = "thread-mention-empty"
    case threadSkills = "thread-skills"
    case threadSkillPicked = "thread-skill-picked"
    case threadError = "thread-error"
    case threadFolded = "thread-folded"
    case threadFoldOpen = "thread-fold-open"
    case threadStopped = "thread-stopped"
    case threadWorkingRows = "thread-working-rows"
    case modelSheet = "model-sheet"
    case modelSheetCodex = "model-sheet-codex"
    case modelSheetNotReady = "model-sheet-not-ready"
    case modelSheetLong = "model-sheet-long"
    case modelSheetEfforts = "model-sheet-efforts"
    case newThread = "new-thread"
    case newThreadEmpty = "new-thread-empty"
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
    case review
    case reviewLoading = "review-loading"
    case reviewEmpty = "review-empty"
    case reviewError = "review-error"
    case threadImages = "thread-images"
    case composerImages = "composer-images"
    case imageViewer = "image-viewer"

    static let current = ProcessInfo.processInfo.environment["COMET_SCENE"].flatMap(DebugScene.init(rawValue:))
    private static let worstCase = ProcessInfo.processInfo.environment["COMET_SCENE_WORST"] == "1"

    var thread: DemoThread? {
        switch self {
        case .thread, .threadError, .threadMention, .threadMentionEmpty, .threadSkills, .threadSkillPicked, .modelSheet, .modelSheetCodex, .modelSheetNotReady, .modelSheetLong, .modelSheetEfforts,
             .spaceSheet, .review, .reviewLoading, .reviewEmpty, .reviewError, .threadImages, .composerImages, .imageViewer:
            .conversation
        case .threadRich: .rich
        case .threadWorking: .working
        case .threadPermission: .permission
        case .threadQuestion: .question
        case .threadQueued: .queued
        case .threadSystem: .system
        case .threadChangesLong, .threadScrolled: .changesLong
        case .threadCompacting: .compacting
        case .threadCompacted: .compacted
        case .threadLoading, .threadHistoryError: .loading
        case .threadEmpty: .empty
        case .threadFolded: .folded
        case .threadFoldOpen: .foldOpen
        case .threadStopped: .stopped
        case .threadWorkingRows: .workingRows
        default: nil
        }
    }

    // The tab the scene opens. The empty Space sheet opens on a demo tab whose project has no changes, scripts or pull
    // request.
    var tabId: String? {
        self == .spaceSheetEmpty ? "labels" : thread?.tabId
    }

    var review: ReviewScope? {
        switch self {
        case .review, .reviewLoading, .reviewEmpty, .reviewError: .git
        default: nil
        }
    }

    var gallery: ImageGallery? {
        self == .imageViewer ? ImageGallery(id: Self.imagesItem, images: SampleImages.all(worstCase: Self.worstCase), index: 0) : nil
    }

    private static let imagesItem = "u1"

    var sheet: ActiveSheet? {
        let tabId = DemoThread.conversation.tabId
        return switch self {
        case .settings, .settingsDemo: .settings()
        case .appearance: .settings(page: .appearance)
        case .modelSheet, .modelSheetLong, .modelSheetEfforts: .model(tabId: tabId)
        case .modelSheetCodex: .model(tabId: tabId, agent: .codex)
        case .modelSheetNotReady: .model(tabId: tabId, agent: .antigravity)
        case .newThreadModel: .newThreadModel(agent: .codex)
        case .folders, .foldersError: .folders
        case .macSheet, .macSheetDemo: .mac
        case .spaceSheet: .space(tabId: tabId)
        case .spaceSheetEmpty: .space(tabId: "labels")
        case .pairManual, .pairConnecting, .pairConfirm, .pairFailed: .pairing
        default: nil
        }
    }

    var composing: Bool {
        switch self {
        case .newThread, .newThreadEmpty, .newThreadModel, .folders, .foldersError: true
        default: false
        }
    }

    var focusesComposer: Bool {
        switch self {
        case .threadMention, .threadMentionEmpty, .threadSkills, .threadSkillPicked, .composerImages: true
        default: false
        }
    }

    // Opens the thread this far down, so it runs under the header and under the composer.
    var scrolledTo: CGFloat? { self == .threadScrolled ? 420 : nil }

    var swipedThreadId: String? { self == .homeSwiped ? "plan" : nil }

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
        store.enableDemoMode(worstCase: Self.worstCase, thread: thread, models: models, review: demoReview, shown: self == .settingsDemo || self == .macSheetDemo)
        let mac = store.connectionState.pairedMac
        let tabId = DemoThread.conversation.tabId
        switch self {
        case .homeSearch:
            store.searchQuery = "ios"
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
        case .threadMention:
            store.drafts[tabId] = ComposerDraft(text: "Fix the swipe in @tabs")
        case .threadMentionEmpty:
            let picked = ComposerDraft.mention("native/src/tabs.rs")
            store.drafts[tabId] = ComposerDraft(text: "Then check \(picked) and @zebra", picked: [picked])
        case .threadSkills:
            store.drafts[tabId] = ComposerDraft(text: "/")
        case .threadSkillPicked:
            store.drafts[tabId] = ComposerDraft(text: "/code-review ", picked: ["/code-review"])
        case .newThread:
            store.startNewThread()
            store.editNewThread(ComposerDraft(text: pick(
                "Add image support to the iOS thread",
                "Add image support to the iOS thread, and make sure the images sent from the desktop show up on the phone too, including pasted screenshots"
            )))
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
                "The Mac declined this iPhone.",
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
        case .threadHistoryError:
            store.sessions[tabId]?.historyError = "This thread is too large to load on iPhone."
        case .home, .homeSwiped, .firstRun, .settings, .settingsDemo, .appearance, .thread, .threadRich, .threadWorking, .threadPermission, .threadQuestion,
             .threadQueued, .threadSystem, .threadChangesLong, .threadScrolled, .threadFolded, .threadFoldOpen, .threadStopped, .threadWorkingRows, .threadCompacting, .threadCompacted, .threadLoading, .threadEmpty, .modelSheet,
             .modelSheetCodex, .modelSheetNotReady, .modelSheetLong, .modelSheetEfforts, .spaceSheet, .spaceSheetEmpty,
             .review, .reviewLoading, .reviewEmpty, .reviewError:
            break
        }
        return store
    }
}
#endif
