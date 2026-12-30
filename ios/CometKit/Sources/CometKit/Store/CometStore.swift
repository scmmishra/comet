import CometPush
import Foundation
import Observation

public enum ConnectionState: Sendable, Equatable {
    case unpaired
    case connecting(host: String)
    case connectingToMac(PairedMac)
    case pairingPending(confirmCode: String, hostname: String)
    case connected(PairedMac)
    case reconnecting(PairedMac, reason: String)
    case disconnected(PairedMac, reason: String)
    case revoked(macName: String?, reason: String)
    case pairingFailed(reason: String)

    public var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }

    // The Mac was reached and is not now, so what shows may be out of date.
    public var isStale: Bool {
        switch self {
        case .reconnecting, .disconnected: true
        case .unpaired, .connecting, .connectingToMac, .pairingPending, .connected, .revoked, .pairingFailed: false
        }
    }

    public var pairedMac: PairedMac? {
        switch self {
        case .connectingToMac(let mac), .connected(let mac), .reconnecting(let mac, _), .disconnected(let mac, _):
            return mac
        default:
            return nil
        }
    }

    // Whether the phone lost the Mac it was paired with, or went to another one, so nothing of the old one may stay on
    // screen. A lost connection keeps the Mac, and the demo is none.
    public func hasLeftMac(of old: ConnectionState) -> Bool {
        guard let left = old.pairedMac?.serverId else { return false }
        return left != pairedMac?.serverId && ![left, pairedMac?.serverId].contains(DemoFixture.serverId)
    }
}

public enum TabFilterMode: String, Sendable, CaseIterable {
    case all
    case needsApproval
    case working

    public var label: String {
        switch self {
        case .all: return "All Threads"
        case .needsApproval: return "Needs Approval"
        case .working: return "Working"
        }
    }
}

public enum TabStatus: Sendable, Equatable {
    case asking(String)
    case working(String?)
    case idle(branch: String?, changes: SpaceChanges?)
}

public enum Attention: Sendable, Equatable {
    case needsYou
    case unread
}

// A tab the store opened for the user, such as a fork. The app goes to it.
public struct OpenedTab: Sendable, Equatable {
    public let id: UUID
    public let tabId: String

    public init(id: UUID = UUID(), tabId: String) {
        self.id = id
        self.tabId = tabId
    }
}

public struct StoreNotice: Sendable, Equatable, Identifiable {
    public enum Kind: Sendable, Equatable {
        case success
        case info
        case error
    }

    public let id: UUID
    public let kind: Kind
    public let message: String
    // What went wrong underneath, in the words of the tool that failed.
    public var detail: String?
}

public enum DraftTarget: Sendable, Equatable {
    case thread(String)
    case newThread
}

public struct StoppingState: Sendable, Equatable {
    public var since: Double
    public var unresponsive: Bool
    public var forcing: Bool

    public init(since: Double, unresponsive: Bool, forcing: Bool = false) {
        self.since = since
        self.unresponsive = unresponsive
        self.forcing = forcing
    }
}

public struct RetryNotice: Sendable, Equatable {
    public let attempt: Int
    public let maxRetries: Int?
    public let delayMs: Double
    public let error: String

    public init(attempt: Int, maxRetries: Int? = nil, delayMs: Double, error: String) {
        self.attempt = attempt
        self.maxRetries = maxRetries
        self.delayMs = delayMs
        self.error = error
    }

    public var title: String {
        if let maxRetries { return "Retrying (\(attempt)/\(maxRetries))" }
        return "Retrying (\(attempt))"
    }

    public var detail: String {
        let when: String
        if delayMs <= 0 {
            when = ""
        } else if delayMs < 1000 {
            when = " Retrying in \(Int(delayMs.rounded()))ms."
        } else {
            let formatted = String(format: "%.1f", delayMs / 1000)
            let seconds = formatted.hasSuffix(".0") ? String(formatted.dropLast(2)) : formatted
            when = " Retrying in \(seconds)s."
        }
        return "\(error.oneLine)\(when)"
    }
}

public struct TabSessionState: Sendable, Equatable {
    public enum History: Sendable, Equatable {
        case notLoaded
        // Items from an earlier connection, shown while the core sends the thread again.
        case stale
        case loaded
    }

    public var items: [ThreadItem] = []
    // Nil while the core has sent none, so the thread draws its items flat.
    public var rows: [ThreadRow]?
    // What the user or a search opened or closed: folds, groups, steps, changes cards, and the rest of a long edit. An
    // id that is not here is as it starts. That is closed, but for the step of an edit. Nothing is saved.
    public var open: [String: Bool] = [:]
    public var busy: Bool = false
    var coreCanStop: Bool?
    public var stoppingState: StoppingState?
    public var retry: RetryNotice?
    public var stopping: Bool {
        get { stoppingState != nil }
        set { stoppingState = newValue ? (stoppingState ?? StoppingState(since: 0, unresponsive: false)) : nil }
    }
    public var context: ContextReading?
    // In the order the core sent them. `subagentsByStart` is the order to show them in.
    public var subagents: [Subagent] = []
    // The delegated tasks of earlier turns, the newest first.
    public var earlierSubagents: [Subagent] = []
    // The requests for an earlier task's prompt and items, and their answers, by the task's id. They stay apart from the
    // record, which the core sends again without them after every history.
    public var subagentLoads: [String: SubagentLoad] = [:]
    public var background: [BackgroundCommand] = []
    public var queued: [QueuedMessage] = []
    public var queueHeld: Bool = false
    public var unread: Bool = false
    public var history: History = .notLoaded
    public var historyError: String?
    // The thread this one is a fork of.
    public var forkedFrom: ForkSource?
    // What the phone sends back for the items the Mac holds above these. Nil once the thread is whole.
    public var older: String?
    // The page asked for and not yet answered. A page that answers anything else is stale.
    var olderRequest: OlderRequest?

    public init() {}

    public struct SubagentLoad: Sendable, Equatable {
        let reqId: String
        var loaded: Subagent?
        public var error: String?
    }

    struct OlderRequest: Sendable, Equatable {
        let before: String
        let reqId: String
    }

    // A page holds older items. An item the phone already holds keeps its own copy, since a live event that reached
    // the phone first is newer, and takes the page's place, since an event for an item the phone lacked appended it.
    mutating func prepend(_ page: [ThreadItem]) {
        let pageIds = Set(page.map(\.id))
        let held = Dictionary(items.lazy.filter { pageIds.contains($0.id) }.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        items = page.map { held[$0.id] ?? $0 } + items.filter { !pageIds.contains($0.id) }
    }

    // A first page for a thread the phone already holds, as after a reconnect, is its newest turns again. The items
    // above the page are from finished turns, so the phone keeps the ones it holds and its place in the paging. Without
    // them the thread is a few turns long until the pages come again, and a view scrolled above those turns shows nothing.
    // A held item that was still open may have ended while the phone was away, so then the page replaces the thread.
    mutating func take(history page: [ThreadItem], older: String?) {
        if let older, let cut = items.firstIndex(where: { $0.id == older }), cut > 0,
           !items[..<cut].contains(where: { $0.isOpenRequest || $0.isRunningTool })
        {
            let pageIds = Set(page.map(\.id))
            items = items[..<cut].filter { !pageIds.contains($0.id) } + page
        } else {
            items = page
            self.older = older
        }
    }

    // The oldest first, so a new request waits its turn and never takes the place of the one being read.
    public var pendingPermissions: [PermissionRequest] {
        items.compactMap(PermissionRequest.init(waiting:))
    }

    public var pendingPermission: PermissionRequest? { pendingPermissions.first }

    // The oldest first, as with the permissions.
    public var pendingQuestion: (id: String, requestId: String, questions: [Question])? {
        for item in items {
            if case .question(let id, let reqId, let questions, let answered) = item,
               answered != true
            {
                return (id, reqId, questions)
            }
        }
        return nil
    }

    // A new connection's core sends `busy` and `stopping` only while a turn runs, the queue only while it holds
    // messages, the requests of a background tab only while they are open, and the subagents and background commands
    // only of a session it still runs. History comes once the thread is asked for. So the rest goes, or it would stay
    // as it was before the connection dropped. The thread on screen keeps its requests until its history replaces them.
    mutating func forgetConnection(keepRequests: Bool) {
        if history == .loaded { history = .stale }
        if !keepRequests { items.removeAll(where: \.isOpenRequest) }
        forgetWork()
        subagentLoads = [:]
        queued = []
        queueHeld = false
        historyError = nil
        olderRequest = nil
    }

    // The core sends back what still runs, after a reconnect and after every history.
    mutating func forgetWork() {
        busy = false
        coreCanStop = nil
        stoppingState = nil
        retry = nil
        subagents = []
        earlierSubagents = []
        background = []
    }

    // Stop ends the turn and the delegated tasks. An agent's own background subagent outlives a Stop between turns.
    // An older core does not say, so its thread goes by the turn and the delegated tasks.
    public var canStop: Bool {
        coreCanStop ?? (busy || subagents.contains(where: \.isRunningTask))
    }

    public var needsAttention: Bool {
        pendingPermission != nil || pendingQuestion != nil
    }

    public var attention: Attention? {
        needsAttention ? .needsYou : unread ? .unread : nil
    }

    public var subagentsByStart: [Subagent] {
        subagents.sorted { $0.startedAt < $1.startedAt }
    }

    public var allSubagents: [Subagent] {
        subagentsByStart + earlierSubagents
    }

    public func subagent(_ id: String) -> Subagent? {
        subagents.first { $0.id == id } ?? earlierSubagents.first { $0.id == id }.map { subagentLoads[id]?.loaded ?? $0 }
    }

    public func needsLoad(subagent id: String) -> Bool {
        subagentLoads[id] == nil && earlierSubagents.contains { $0.id == id }
    }

    // What the title pill counts as running work. It counts a subagent that needs the user apart.
    public var runningWork: Int {
        subagents.count { $0.state == .running } + background.count
    }

    public var backgroundHeading: String {
        "Background · \(background.count) running"
    }

    // Demo mode's own rewind and fork.
    mutating func cut(from id: String) {
        items = Array(items.prefix { $0.id != id })
        rows = rows.map { Array($0.prefix { $0.id != id }) }
    }

    func userMessage(after id: String) -> String? {
        items.drop { $0.id != id }.dropFirst().first { if case .user = $0 { true } else { false } }?.id
    }

    mutating func apply(subagentEvent event: ThreadEvent) {
        switch event {
        case .subagent(let subagent):
            // A task that goes on is loaded again once it is back in the record, since it has done more by then.
            subagentLoads[subagent.id] = nil
            if let index = subagents.firstIndex(where: { $0.id == subagent.id }) {
                subagents[index] = subagent
            } else {
                subagents.append(subagent)
            }
        case .subagentMeta(var meta):
            if let index = subagents.firstIndex(where: { $0.id == meta.id }) {
                meta.items = subagents[index].items
                subagents[index] = meta
            } else {
                meta.items = []
                subagents.append(meta)
            }
        case .subagentItems(let id, let items, let toolUses):
            guard let index = subagents.firstIndex(where: { $0.id == id }) else { return }
            subagents[index].put(items, toolUses: toolUses)
        case .subagentItemsRemove(let id, let ids):
            guard let index = subagents.firstIndex(where: { $0.id == id }) else { return }
            let gone = Set(ids)
            subagents[index].items?.removeAll { gone.contains($0.id) }
        case .subagentsDrop(let ids):
            subagents.removeAll { ids.contains($0.id) }
        case .subagentsEarlier(let record):
            earlierSubagents = record
        case .background(let commands):
            background = commands
        default:
            break
        }
    }

    // The agent holds only a summary of what came before its newest finished compaction.
    public var summarizedBefore: Int? {
        items.lastIndex { if case .compaction(_, "done", _, _, _) = $0 { true } else { false } }
    }
}

private extension ThreadItem {
    var isOpenRequest: Bool {
        switch self {
        case .permission(_, _, _, _, _, _, _, let answered), .question(_, _, _, let answered): answered != true
        default: false
        }
    }
}

@MainActor
@Observable
public final class CometStore {
    public var connectionState: ConnectionState = .unpaired
    public var coreVersion: String?
    public var macHome: String = ""

    public var tabs: [TabInfo] = []
    // The tab in front on the Mac, as the core last said. A tab save sends it back unchanged, so the phone never moves it.
    public private(set) var coreActiveTabId: String?
    public var recentProjects: [String] = []
    public var agents: [AgentInfo] = []
    public var settings: CometSettings?
    // The theme the Mac said last. The demo has settings of its own, and does not change it.
    public private(set) var macColorTheme: ColorTheme?
    public var spaces: [String: Space] = [:]
    public var tabBranches: [String: String] = [:]
    var branchNotices = BranchNotices()
    var newWorktrees = NewWorktrees() {
        didSet { draftsChanged() }
    }
    // By tab.
    public internal(set) var worktreeRemovals: [String: WorktreeRemoval] = [:]
    var shownTerminal: TerminalScreen?
    // The terminals a typed line is on its way to.
    var terminalsTyping: Set<String> = []
    public let sessions = Sessions()
    public let finder: ThreadFinder
    public let plugins = PluginStore()
    public let dock = WorkspaceDockPrefs()
    public var drafts: [String: ComposerDraft] = [:] {
        didSet { draftsChanged() }
    }
    // Kept when the new-thread card closes, until it is sent.
    public private(set) var newThread: NewThreadDraft? {
        didSet { draftsChanged() }
    }
    public private(set) var projectSkills: [String: [AgentId: [Skill]]] = [:]
    private var projectModels: [String: [AgentId: [ModelOption]]] = [:]
    var projectCommands: [String: ManagedList<CommandInfo>] = [:]
    public var commandDraft: CommandDraft?
    // By the project's folder, with the request that looks now.
    var iconSearches: [String: (reqId: String, state: IconSearch)] = [:]
    public internal(set) var mcpServers = ManagedList<McpServerListing>()
    // The server the form shows. Nil while no form is open.
    public var mcpDraft: McpServerDraft?
    public internal(set) var mcpSignIn: McpSignIn?
    public internal(set) var skillLibrary = ManagedList<SkillListing>()
    // The plugins on the Mac. `plugins` is what they draw.
    public internal(set) var pluginLibrary = ManagedList<PluginListing>()
    public private(set) var reviews: [String: ReviewState] = [:]
    public private(set) var reviewScopes: [String: ReviewScope] = [:]
    // Comments on lines of a review, by tab, until the next message takes them.
    private var diffComments: [String: [DiffComment]] = [:]
    // The files read last, the newest at the end.
    private var files: [FileRead] = []
    // By request id, so a half-written answer outlives the view that shows it.
    public var questionDrafts: [String: QuestionDraft] = [:]
    // By the project the list was asked for. A thread's own `project` may be another worktree of it.
    private var pastThreadLists: [String: PastThreads] = [:]
    // The list each project asked for last, by its reqId.
    private var pastThreadRequests: [String: String] = [:]

    public var fsEntries: [FsEntry] = []
    public var fsPath: String = ""
    public var fsParent: String?
    public var fsLoading: Bool = false
    public private(set) var fsError: String?

    public var searchQuery: String = ""
    public var filterMode: TabFilterMode = .all
    public private(set) var notice: StoreNotice?
    // The Mac's `STOP_AGAIN`.
    private static let stopAgain = Duration.seconds(1.5)
    private var escaped: (tabId: String, at: ContinuousClock.Instant)?
    // The demo data stands in for a Mac, so nothing goes to a core.
    public private(set) var demoMode: Bool = false
    // The app says it shows demo data. Debug scenes load the same data as a paired Mac's, so screenshots show the
    // app as it looks when connected.
    public private(set) var demoShown: Bool = false

    public let credentials: CredentialStoring
    public let assets = AssetStore()
    public internal(set) var lastOpened: OpenedTab?
    private var transport: RemoteConnection?
    // Names `transport`, so the events of a connection the store let go of count no more.
    private var transportId: UUID?
    // The pairing in progress took the phone off a connected Mac, which sends it no notifications until it connects
    // again. So a pairing that does not complete goes back to that Mac.
    private var pairingLeftMac = false
    // The thread on the phone's screen.
    private(set) var viewedTabId: String?
    private(set) var coreFeatures: Set<String> = []
    // The turns at the end of a thread that come first. The rest follow in pages.
    static let firstPageTurns = 10
    static let keptFiles = 4
    public static let unreachable = "Can’t reach your Mac. Check that it is awake and on Tailscale."
    // The viewed thread asks for its history again once the new connection's tabs say it is still open.
    private var reloadViewedOnTabs = false
    // By the token of the view that shows the review, so a view that goes away late does not end its successor's watch.
    private var watchedReviews: [UUID: (tabId: String, scope: ReviewScope)] = [:]
    private var reloadWatchedReviewsOnTabs = false
    // The tab of each half-answered question a reconnect dropped. The core sends a background tab's open questions
    // again only after its tabs, so until then these drafts have no question to belong to.
    private var awaitedQuestions: [String: String] = [:]
    private var outboundSends = OutboundSends()
    private var fetchedSpaces = Set<String>()
    private var fetchedLayouts: Set<String> = []
    private var fetchedProjectPlugins: Set<String> = []
    private var fetchedSetups = false
    private var lastPluginVisible: (tabId: String?, views: [String])?
    private var fileSearches = CometStore.noFileSearches
    private static let noFileSearches = Dictionary(uniqueKeysWithValues: FileSearchPlace.allCases.map { ($0, FileSearch($0)) })
    private var demoFiles: [String: [String]] = [:]
    private var demoFolders: [String: [FsEntry]] = [:]
    private var demoLocked: Set<String> = []
    private var demoReviews: [String: [ReviewFile]] = [:]
    private var demoReview: DemoReview = .changes
    private var folderRequest: (path: String?, reqId: String)?
    // The saved thread each tab runs, as `thread.session` said. An agent it left out is the tab's own.
    private var tabSessions: [String: (sessionId: String, agent: AgentId?)] = [:]
    // A past thread opened in a tab, until its history comes. A nil `reqId` is not sent on this connection yet.
    // `bound` says the core's `thread.session` named the thread, so the resume reached the core.
    private var resumes: [String: (agent: AgentId, threadId: String, reqId: String?, bound: Bool)] = [:]
    // The messages rewinds were asked to, until the core says it rewound. It can refuse.
    private var askedRewinds: [AskedRewind] = []
    private struct AskedRewind {
        let tabId: String
        let messageId: String
        let text: String
        let images: [ImageAttachment]
        // The items before the message, which a rewind leaves in the thread.
        let earlier: Set<String>
        // The connection that asked is gone, and the answer with it.
        var unanswered = false
    }
    private var demoPastThreads: [String: [ThreadSummary]] = [:]
    private var demoPastThreadsAnswer: DemoPastThreads = .listed
    // Tests read the messages the store sends here, in order, instead of over a connection.
    var sentForTesting: [String]?
    var sentBytesForTesting: [Data]?
    var failNextSendForTesting = false
    // Runs before bytes go, so a test can hold them on their way.
    var holdBytesForTesting: (@MainActor () async -> Void)?

    // A saved new-thread draft, until the new-thread card first opens.
    private var savedNewThread: SavedNewThread?
    private let draftStore: DraftStoring
    let pushKeys: PushKeyStoring
    let defaults: UserDefaults
    var push: PushState
    private var lastSavedDrafts = SavedDrafts()
    // Internal so a test can wait for the save itself, not for a time.
    var draftSave: Task<Void, Never>?
    // Typing saves the drafts once it pauses, so a keystroke never waits on the disk.
    static let draftSaveDelay = Duration.milliseconds(400)

    public init(
        credentials: CredentialStoring = KeychainCredentialStore(),
        drafts: DraftStoring = InMemoryDraftStore(),
        pushKeys: PushKeyStoring = InMemoryPushKeys(),
        defaults: UserDefaults = .standard
    ) {
        self.credentials = credentials
        self.draftStore = drafts
        self.pushKeys = pushKeys
        self.defaults = defaults
        push = PushState(defaults: defaults)
        finder = ThreadFinder(sessions: sessions)
        restoreDrafts()
        if let mac = credentials.loadPairedMac() {
            connectionState = .connectingToMac(mac)
        }
    }

    // MARK: - Connection Lifecycle

    public func startIfPaired() {
        guard !demoMode, let mac = credentials.loadPairedMac() else { return }
        connectAuth(mac: mac)
    }

    public func handleForeground() {
        guard !demoMode else { return }
        if case .connected = connectionState {
            Task {
                await transport?.checkAlive()
                if connectionState.isConnected { sendAssetRequests(assets.retryMissing(force: false)) }
            }
        } else if case .reconnecting = connectionState {
            Task { await transport?.reconnectNow() }
        } else if case .connectingToMac = connectionState {
            Task { await transport?.redialIfStuck() }
        } else if case .disconnected(let mac, _) = connectionState {
            connectAuth(mac: mac)
        }
    }

    // The core sends a thread's history once per connection, so asking again means connecting again. A past thread
    // whose resume failed resumes again.
    public func retryHistory(tabId: String) {
        sessions[tabId]?.historyError = nil
        if resumes[tabId] != nil {
            resumes[tabId]?.reqId = nil
            requestHistory(tabId)
        } else {
            reconnect()
        }
    }

    public func reconnect() {
        guard !demoMode else { return }
        if case .disconnected(let mac, _) = connectionState {
            // After a cancelled pairing, the transport would dial the other Mac again.
            connectAuth(mac: mac)
        } else if transport != nil {
            Task { await transport?.reconnectNow() }
        } else if let mac = credentials.loadPairedMac() {
            connectAuth(mac: mac)
        }
    }

    // A link that is not a pairing code fails a pairing in progress, and leaves a paired Mac alone.
    public func pair(uri rawURI: String, deviceName: String) {
        do {
            let parsed = try DeviceCrypto.parsePairingURI(rawURI)
            startPairing(.pair(
                host: parsed.host,
                ip: parsed.ip,
                port: parsed.port,
                pairingCode: parsed.code,
                deviceName: deviceName
            ))
        } catch {
            if connectionState.pairedMac == nil {
                connectionState = .pairingFailed(reason: error.localizedDescription)
            } else {
                report(error.localizedDescription)
            }
        }
    }

    public func pairManual(_ form: ManualPairing) {
        guard let target = form.target else { return }
        startPairing(.pair(
            host: target.host,
            ip: target.ip,
            port: target.port,
            pairingCode: target.code,
            deviceName: target.deviceName
        ))
    }

    // The Mac it leaves would keep sending notifications.
    private func startPairing(_ mode: ConnectionMode) {
        if connectionState.isConnected {
            if !demoMode { pairingLeftMac = true }
            turnOffPushAndDisconnect()
        }
        demoMode = false
        demoShown = false
        resetRuntimeState()
        // With the paired Mac still in the state, a failed pairing would count as that Mac's failure, and a wrong code
        // as its removal.
        if case .pair(let host, let ip, _, _, _) = mode { connectionState = .connecting(host: host ?? ip ?? "") }
        let conn = ensureConnection()
        Task { await conn.connect(mode: mode) }
    }

    // Also stops a connection attempt to the paired Mac, and then the phone stays disconnected.
    public func cancelPairing() {
        let returns = pairingLeftMac
        pairingLeftMac = false
        dropConnection()
        if let mac = credentials.loadPairedMac() {
            connectionState = .disconnected(mac, reason: "Disconnected")
            if returns { connectAuth(mac: mac) }
        } else {
            connectionState = .unpaired
        }
    }

    public func unpair() {
        turnOffPushAndDisconnect()
        pairingLeftMac = false
        pushKeys.delete()
        credentials.savePairedMac(nil)
        _ = try? credentials.resetKeypair()
        forgetSavedDrafts()
        resetRuntimeState()
        connectionState = .unpaired
    }

    private func turnOffPushAndDisconnect() {
        var last: String?
        if !demoMode, connectionState.isConnected, pushSupported { last = try? OutboundMessage.pushRegister(nil) }
        if let last { sentForTesting?.append(last) }
        dropConnection(after: last)
    }

    // Lets go of the connection first. The next one is then a connection of its own, which a slow message or a late
    // disconnect of this one cannot close.
    private func dropConnection(after last: String? = nil) {
        let conn = transport
        transport = nil
        transportId = nil
        Task {
            if let last { await conn?.send(last) }
            await conn?.disconnect()
        }
    }

    // MARK: - Tabs & Threads

    public var filteredTabs: [TabInfo] {
        let q = ThreadMatch.normalized(searchQuery)
        // Reads the sessions only for a filter, so the list in its usual order does not change with every delta.
        return tabs.filter { tab in
            switch filterMode {
            case .all: break
            case .needsApproval:
                if sessions[tab.id]?.needsAttention != true { return false }
            case .working:
                if sessions[tab.id]?.busy != true { return false }
            }
            if !q.isEmpty {
                let branch = branchFor(tab: tab)
                let pr = spaceForBranch(of: tab)?.pr
                if !ThreadMatch.matches(
                    q,
                    title: tab.title,
                    projectName: project(tab.project).name,
                    branch: branch,
                    prNumber: pr?.number,
                    prTitle: pr?.title,
                    prURL: pr?.url
                ) { return false }
            }
            return true
        }
    }

    // A tab with a plugin sidebar is a workspace. It is listed on its own, not under its project.
    public var workspaceTabs: [TabInfo] {
        filteredTabs.filter { plugins.isWorkspace($0.id) }
    }

    // Unfiltered, so filtering Threads never hides a workspace page.
    public var allWorkspaceTabs: [TabInfo] {
        tabs.filter { plugins.isWorkspace($0.id) }
    }

    // Every workspace the user can go to: each plugin's in the core's order, open or not, then any other open one.
    // A setup with no sidebar has no page of its own.
    public var workspaceChoices: [WorkspaceChoice] {
        var others = allWorkspaceTabs
        let offered = plugins.setups.filter { $0.sidebar != nil }.flatMap { setup -> [WorkspaceChoice] in
            let open = others.filter { plugins.shows(setup, in: $0.id) }
            others.removeAll { open.contains($0) }
            return open.isEmpty ? [.closed(setup)] : open.map(WorkspaceChoice.open)
        }
        return offered + others.map(WorkspaceChoice.open)
    }

    public var threadsAttention: Attention? {
        WorkspaceDockPrefs.highest(tabs.filter { !plugins.isWorkspace($0.id) }.map { attention(for: $0.id) })
    }

    // What waits on the pages of Home that do not show.
    public func attention(awayFrom page: HomePage) -> Attention? {
        let workspaces = allWorkspaceTabs.filter { page != .workspace($0.id) }.map { attention(for: $0.id) }
        return WorkspaceDockPrefs.highest(workspaces + (page == .threads ? [] : [threadsAttention]))
    }

    public func workspaceKey(for choice: WorkspaceChoice) -> String {
        let sidebar = switch choice {
        case .open(let tab): plugins.layouts[tab.id]?.sidebar?.id
        case .closed(let setup): setup.sidebar
        }
        return WorkspaceDockPrefs.workspaceKey(for: choice, sidebar: sidebar)
    }

    // The folder of each project. A thread in a worktree goes under its main project.
    public var groupedProjectPaths: [String] {
        var seen = Set<String>()
        var result: [String] = []
        for tab in filteredTabs where !plugins.isWorkspace(tab.id) {
            let dir = project(tab.project).dir
            if seen.insert(dir).inserted {
                result.append(dir)
            }
        }
        return result
    }

    public func tabs(inProject project: String) -> [TabInfo] {
        filteredTabs.filter { isThread($0, inProject: project) }
    }

    private func isThread(_ tab: TabInfo, inProject project: String) -> Bool {
        self.project(tab.project).dir == project && !plugins.isWorkspace(tab.id)
    }

    public var hasSearchQuery: Bool { !ThreadMatch.normalized(searchQuery).isEmpty }

    // A search shows every match, so it opens the projects the user collapsed until it ends.
    public func isCollapsed(_ project: String, in collapsed: Set<String>) -> Bool {
        !hasSearchQuery && collapsed.contains(project)
    }

    // The threads in the order the list shows them, workspaces first and then by project, as ⌘1 to ⌘9 count them.
    public var listedTabs: [TabInfo] {
        workspaceTabs + groupedProjectPaths.flatMap(tabs(inProject:))
    }

    public static let numberedTabs = 9

    // The thread ⌘ and a number opens, counting from 1.
    public func tab(number: Int) -> TabInfo? {
        let listed = listedTabs
        guard (1...Self.numberedTabs).contains(number), number <= listed.count else { return nil }
        return listed[number - 1]
    }

    public func session(for tabId: String) -> TabSessionState {
        sessions[tabId] ?? TabSessionState()
    }

    public func branchFor(tab: TabInfo) -> String? {
        tabBranches[tab.id] ?? spaces[tab.project]?.branch
    }

    // A Space's changes and PR belong to its branch. A thread in a worktree on another branch has its own.
    public func spaceForBranch(of tab: TabInfo) -> Space? {
        guard let space = spaces[tab.project] else { return nil }
        let branch = branchFor(tab: tab)
        return branch == nil || branch == space.branch ? space : nil
    }

    // The project and the branch a thread works on, as the line under its title.
    public func place(of tab: TabInfo) -> String {
        let name = project(tab.project).name
        guard let branch = branchFor(tab: tab), !branch.isEmpty else { return name }
        return "\(name) · \(branch)"
    }

    public func status(for tab: TabInfo) -> TabStatus {
        let sess = session(for: tab.id)
        if let permission = sess.pendingPermission {
            return .asking("Allow \(permission.detail)?")
        }
        if let question = sess.pendingQuestion {
            return .asking(question.questions.first?.question ?? "Answer a question")
        }
        if sess.busy {
            switch sess.items.last {
            case .tool(_, _, _, _, _, _, _, let label, _), .thinking(_, _, _, let label): return .working(label)
            default: return .working(nil)
            }
        }
        return .idle(branch: branchFor(tab: tab), changes: spaceForBranch(of: tab)?.changes.flatMap { $0.additions + $0.deletions > 0 ? $0 : nil })
    }

    public func lastActivity(for tabId: String) -> Date? {
        let stamps = session(for: tabId).items.compactMap { item -> Double? in
            switch item {
            case .user(_, _, _, let at, _, _, _), .text(_, _, _, let at, _): return at
            default: return nil
            }
        }
        return stamps.max().map { Date(timeIntervalSince1970: $0 / 1000) }
    }

    public func attention(for tabId: String) -> Attention? {
        sessions.attention(tabId)
    }

    // A thread that waits for approval outweighs one that is only unread.
    public func otherAttention(excluding tabId: String?) -> Attention? {
        let found = tabs.filter { $0.id != tabId }.compactMap { attention(for: $0.id) }
        return found.contains(.needsYou) ? .needsYou : found.first
    }

    public func agent(_ id: AgentId) -> AgentInfo? {
        agents.first { $0.id == id }
    }

    // An agent with its models as the project's own config runs them, else with its own list.
    public func agent(_ id: AgentId, in project: String?) -> AgentInfo? {
        guard var info = agent(id) else { return nil }
        if let models = project.flatMap({ projectModels[$0]?[id] }) { info.models = models }
        return info
    }

    public func agents(in project: String?) -> [AgentInfo] {
        agents.compactMap { agent($0.id, in: project) }
    }

    public func agentName(_ id: AgentId) -> String {
        agent(id)?.name ?? id.displayName
    }

    public func agentName(_ id: String) -> String {
        AgentId(rawValue: id).map(agentName) ?? id
    }

    public func runsOn(_ subagent: Subagent, in tab: TabInfo) -> String {
        let facts = if let agent = subagent.agent {
            [agentName(agent), subagent.model, subagent.effort.map(ModelOption.effortLabel)]
        } else {
            [agentName(tab.agent), subagent.type]
        }
        return facts.compactMap { $0 }.joined(separator: " · ")
    }

    // Under the background commands, as the Mac app's background card says it: only an agent that wakes itself when
    // one ends picks up again, and only once it is idle.
    public func backgroundNote(tab: TabInfo) -> String? {
        guard !session(for: tab.id).busy, agent(tab.agent)?.features.contains("background-wake") == true else { return nil }
        return "\(agentName(tab.agent)) picks up again when one finishes."
    }

    public func openTab(_ tabId: String) {
        viewedTabId = tabId
        sessions.mutate(tabId) { $0.unread = false }
        if !demoMode && session(for: tabId).history != .loaded {
            requestHistory(tabId)
        } else {
            requestOlder(tabId)
        }
        if let tab = tabs.first(where: { $0.id == tabId }) { refreshSpace(tab.project) }
    }

    public func leaveTab() {
        viewedTabId = nil
        lastOpened = nil
    }

    // MARK: - New Thread

    // A project header names its project. The + on home keeps the draft's project, else takes the most recent one.
    public func startNewThread(in project: String? = nil) {
        let agent = settings?.threads.agent ?? .claude
        let starting = project ?? savedNewThread?.project ?? recentProjects.first
        var draft = newThread ?? NewThreadDraft(
            project: starting,
            choice: .starting(on: agent, info: self.agent(agent, in: starting), defaults: settings?.agents[agent.rawValue])
        )
        if newThread == nil, let saved = savedNewThread {
            draft.message = saved.message.draft
            draft.newWorktree = saved.newWorktree ?? false
            savedNewThread = nil
        }
        draft.project = project ?? draft.project ?? recentProjects.first
        newThread = draft
        if let chosen = draft.project { refreshSpace(chosen) }
    }

    // The recent projects, with the chosen one first when it came from the folder list.
    public var newThreadProjects: [String] {
        guard let chosen = newThread?.project, !recentProjects.contains(chosen) else { return recentProjects }
        return [chosen] + recentProjects
    }

    public var canSendNewThread: Bool {
        newThread?.isReady == true && connectionState.isConnected
    }

    public func chooseNewThreadProject(_ project: String) {
        guard newThread != nil else { return }
        newThread?.project = project
        refreshSpace(project)
    }

    public func editNewThread(_ message: ComposerDraft) {
        newThread?.message = message
    }

    public func pickNewThreadModel(agent: AgentId, model: String) {
        guard let draft = newThread, let info = self.agent(agent, in: draft.project),
              let next = draft.choice.picking(model, on: info, defaults: settings?.agents[agent.rawValue]) else { return }
        newThread?.choice = next
    }

    public func setNewThreadEffort(_ effort: String?) {
        newThread?.choice.effort = effort
    }

    public func setNewThreadFast(_ fast: Bool) {
        newThread?.choice.fast = fast
    }

    public func setNewThreadMode(_ mode: PermissionMode) {
        newThread?.choice.permissionMode = mode
    }

    public func setNewThreadWorktree(_ on: Bool) {
        newThread?.newWorktree = on
    }

    public enum ImageAssetState: Sendable, Equatable {
        case ready(ImageAttachment, generation: Int)
        case loading
        case unavailable
    }

    // The core learns of the tab before its first message, as when the Mac app opens a folder with a prompt.
    public func sendNewThread() -> String? {
        guard canSendNewThread, let draft = newThread, let tab = draft.thread(id: UUID().uuidString.lowercased()) else { return nil }
        let text = draft.message.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let images = draft.message.images.map(\.attachment)
        guard checkImageBudget(images) else { return nil }
        if demoMode {
            showNewThread(tab)
            sendMessage(tabId: tab.id, text: text, images: images)
            return tab.id
        }
        let clientId = UUID().uuidString.lowercased()
        let tracksEcho = supportsSendClientId
        let save: String, send: String
        do {
            save = try OutboundMessage.tabsSave(tabs: tabs + [tab], active: coreActiveTabId)
            send = try OutboundMessage.sessionSend(tabId: tab.id, text: text, images: images, newWorktree: draft.newWorktree, clientId: tracksEcho ? clientId : nil)
        } catch {
            report(error.localizedDescription)
            return nil
        }
        if draft.newWorktree { newWorktrees.make(tab.id) }
        if sentForTesting != nil {
            showNewThread(tab)
            outboundSends.track(clientId: clientId, tabId: tab.id, text: text, images: images, newThread: draft)
            if failNextSendForTesting {
                failNextSendForTesting = false
                failPendingSend(clientId)
            } else {
                sentForTesting?.append(contentsOf: [save, send])
                if !tracksEcho { outboundSends.settle(clientId) }
            }
        } else if let transport {
            showNewThread(tab)
            outboundSends.track(clientId: clientId, tabId: tab.id, text: text, images: images, newThread: draft)
            Task { [weak self] in
                guard await transport.send(save), await transport.send(send) else {
                    self?.failPendingSend(clientId)
                    return
                }
                if !tracksEcho { self?.outboundSends.settle(clientId) }
            }
        } else {
            newWorktrees.settle(tab.id)
            report(Self.unreachable)
            return nil
        }
        return tab.id
    }

    private func showNewThread(_ tab: TabInfo) {
        newThread = nil
        tabs.append(tab)
        var s = TabSessionState()
        s.history = .loaded
        sessions[tab.id] = s
    }

    // The write may fail only after the user left this Mac for the demo or unpaired it, and then the draft goes too.
    private func takeBackNewThread(_ draft: NewThreadDraft, unsaved tabId: String? = nil) {
        guard !demoMode, connectionState != .unpaired else { return }
        if let tabId {
            tabs.removeAll { $0.id == tabId }
            sessions[tabId] = nil
            newWorktrees.settle(tabId)
        }
        if newThread == nil {
            newThread = draft
        } else {
            if draft.newWorktree, newThread?.project == draft.project { newThread?.newWorktree = true }
            editDraft(.newThread) { $0.prepend(text: draft.message.text, images: draft.message.images.map(\.attachment)) }
        }
        report(Self.unreachable)
    }

    // The folder list opens beside the draft's project, else in the Mac's home folder.
    public func browseForNewThread() {
        browseFolder(path: newThread?.project.map { ($0 as NSString).deletingLastPathComponent })
    }

    public func branch(ofProject project: String) -> String? {
        spaces[project]?.branch
    }

    // A path under the Mac's home folder, written from `~`.
    public func displayPath(_ path: String) -> String {
        guard !macHome.isEmpty, path == macHome || path.hasPrefix(macHome + "/") else { return path }
        return "~" + path.dropFirst(macHome.count)
    }

    @discardableResult
    public func closeTab(_ tabId: String) -> Bool {
        closeTabs([tabId])
    }

    public func reopenClosedTab() {
        guard !demoMode, connectionState.isConnected else { return }
        sendOutbound { try OutboundMessage.tabReopen() }
    }

    public func openTabCount(inProject project: String) -> Int {
        tabs.count { isThread($0, inProject: project) }
    }

    @discardableResult
    public func closeAllTabs(inProject project: String) -> Bool {
        closeTabs(Set(tabs.filter { isThread($0, inProject: project) }.map(\.id)))
    }

    @discardableResult
    private func closeTabs(_ ids: Set<String>) -> Bool {
        guard !ids.isEmpty else { return false }
        let nextTabs = tabs.filter { !ids.contains($0.id) }
        let nextActive = coreActiveTabId.flatMap { ids.contains($0) ? nextTabs.first?.id : $0 }
        // The core has closed the tab of a worktree it removed, and its tabs may come first. Then there is nothing to save.
        if !demoMode, nextTabs.count != tabs.count {
            guard sendOutbound({ try OutboundMessage.tabsSave(tabs: nextTabs, active: nextActive) }) else { return false }
        }
        tabs = nextTabs
        for id in ids {
            sessions[id] = nil
            tabBranches.removeValue(forKey: id)
            tabSessions.removeValue(forKey: id)
            newWorktrees.settle(id)
            resumes.removeValue(forKey: id)
            reviewScopes.removeValue(forKey: id)
            diffComments.removeValue(forKey: id)
        }
        askedRewinds.removeAll { ids.contains($0.tabId) }
        outboundSends.removeTabs(ids)
        watchedReviews = watchedReviews.filter { !ids.contains($0.value.tabId) }
        pruneQuestionDrafts()
        plugins.prune(keepingTabIds: Set(tabs.map(\.id)))
        fetchedLayouts.subtract(ids)
        coreActiveTabId = nextActive
        return true
    }

    func inform(_ message: String) {
        notice = StoreNotice(id: UUID(), kind: .info, message: message)
    }

    func report(_ message: String, detail: String? = nil) {
        notice = StoreNotice(id: UUID(), kind: .error, message: message, detail: detail)
    }

    public func dismissNotice(_ id: UUID) {
        if notice?.id == id { notice = nil }
    }

    public var canSend: Bool { connectionState.isConnected || demoMode }

    // A follow-up left out takes the main choice.
    public func sendDraft(tabId: String, followUp: FollowUp? = nil) {
        guard canSend, canSendDraft(tabId: tabId) else { return }
        let draft = draft(.thread(tabId))
        let images = draft.images.map(\.attachment)
        guard checkImageBudget(images) else { return }
        let text = (comments(tabId: tabId).map(\.message) + [draft.text.trimmingCharacters(in: .whitespacesAndNewlines)].filter { !$0.isEmpty }).joined(separator: "\n\n")
        drafts[tabId] = nil
        diffComments[tabId] = nil
        if !text.isEmpty, let index = tabs.firstIndex(where: { $0.id == tabId }), NewThreadDraft.isUntitled(tabs[index].title) {
            tabs[index].title = NewThreadDraft.title(for: text)
            if !demoMode { saveTabs() }
        }
        sendMessage(tabId: tabId, text: text, images: images, followUp: followUp)
    }

    // Comments on a review are enough to send, as on the Mac.
    public func canSendDraft(tabId: String) -> Bool {
        drafts[tabId]?.hasContent == true || !comments(tabId: tabId).isEmpty
    }

    public func comments(tabId: String) -> [DiffComment] { diffComments[tabId] ?? [] }

    public func addComment(_ comment: DiffComment, tabId: String) {
        diffComments[tabId, default: []].append(comment)
    }

    public func removeComment(_ id: DiffComment.ID, tabId: String) {
        diffComments[tabId]?.removeAll { $0.id == id }
    }

    private func checkImageBudget(_ images: [ImageAttachment]) -> Bool {
        guard ImageAttachment.totalBytes(of: images) <= ImageAttachment.maxMessageBytes else {
            let megabytes = ImageAttachment.maxMessageBytes / 1024 / 1024
            report("The message’s images are larger than \(megabytes) MB together.")
            return false
        }
        return true
    }

    // What Send does with the draft while the agent works. Nil while the agent is idle, since a message then starts a turn.
    public func followUpChoice(tabId: String) -> FollowUpChoice? {
        followUpChoice(tabId: tabId, text: drafts[tabId]?.text ?? "")
    }

    private func followUpChoice(tabId: String, text: String) -> FollowUpChoice? {
        guard session(for: tabId).busy, let tab = tabs.first(where: { $0.id == tabId }) else { return nil }
        return FollowUpChoice(
            text: text,
            preferred: settings?.threads.followUp ?? .steer,
            agentSteers: agent(tab.agent)?.features.contains("steer") == true
        )
    }

    public func sendMessage(tabId: String, text: String, images: [ImageAttachment] = [], followUp: FollowUp? = nil) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !images.isEmpty else { return }
        guard checkImageBudget(images) else { return }

        if demoMode {
            var s = sessions[tabId] ?? TabSessionState()
            s.items.append(.user(id: UUID().uuidString, text: trimmed, images: images, at: Date().timeIntervalSince1970 * 1000, steered: nil, waiting: nil))
            s.busy = true
            sessions[tabId] = s
            Task {
                try? await Task.sleep(for: .milliseconds(450))
                var after = self.sessions[tabId] ?? TabSessionState()
                after.busy = false
                after.items.append(.text(
                    id: UUID().uuidString,
                    text: "This is demo data, so nothing ran. Pair your Mac to run \(trimmed.isEmpty ? "your message" : "**\(trimmed)**") on Claude Code, Codex or Antigravity.",
                    done: true,
                    at: Date().timeIntervalSince1970 * 1000,
                    interrupted: nil
                ))
                self.sessions[tabId] = after
            }
            return
        }

        guard connectionState.isConnected else { return }
        let chosen = followUpChoice(tabId: tabId, text: trimmed).map { followUp ?? $0.main }
        let clientId = UUID().uuidString.lowercased()
        let tracksEcho = supportsSendClientId
        let newWorktree = newWorktrees.take(tabId)
        let payload: String
        do {
            payload = try OutboundMessage.sessionSend(tabId: tabId, text: trimmed, images: images, followUp: chosen, newWorktree: newWorktree, clientId: tracksEcho ? clientId : nil)
        } catch {
            restoreUnsent(tabId: tabId, text: trimmed, images: images, newWorktree: newWorktree)
            report(error.localizedDescription)
            return
        }
        outboundSends.track(clientId: clientId, tabId: tabId, text: trimmed, images: images, newWorktree: newWorktree)
        if sentForTesting != nil {
            if failNextSendForTesting {
                failNextSendForTesting = false
                failPendingSend(clientId)
            } else {
                sentForTesting?.append(payload)
                if !tracksEcho { outboundSends.settle(clientId) }
            }
        } else if let transport {
            Task { [weak self] in
                if await !transport.send(payload) {
                    self?.failPendingSend(clientId)
                } else if !tracksEcho {
                    self?.outboundSends.settle(clientId)
                }
            }
        } else {
            failPendingSend(clientId)
        }
    }

    private var supportsSendClientId: Bool {
        coreFeatures.contains(CometProtocol.sendClientId)
    }

    private func failPendingSend(_ clientId: String) {
        guard let entry = outboundSends.fail(clientId) else { return }
        restore(entry)
    }

    // Each goes before the draft, so the newest goes first to leave them in the order they were sent.
    private func restorePendingSends() {
        let lost = outboundSends.dropConnection(keepForReconnect: supportsSendClientId)
        for entry in lost.reversed() { restore(entry) }
    }

    private static func userClientIds(in items: [ThreadItem]) -> Set<String> {
        Set(items.compactMap { item in
            if case .user(_, _, _, _, _, _, let clientId) = item { clientId } else { nil }
        })
    }

    private func reconcileSends(tabId: String, arrivedClientIds: Set<String>, historyComplete: Bool) {
        let arrived = outboundSends.reconcile(tabId: tabId, arrivedClientIds: arrivedClientIds, historyComplete: historyComplete)
        for entry in arrived { stripRestored(entry) }
    }

    private func stripRestored(_ entry: OutboundSends.Entry) {
        if entry.newThread != nil || !tabs.contains(where: { $0.id == entry.tabId }) {
            guard var draft = newThread else { return }
            // A new thread's draft comes back as it was typed, not trimmed.
            draft.message.removePrepended(text: entry.newThread?.message.text ?? entry.text, images: entry.images)
            let unchanged = entry.newThread.map { $0.project == draft.project && $0.choice == draft.choice && $0.newWorktree == draft.newWorktree } ?? true
            newThread = draft.message.hasContent || !unchanged ? draft : nil
        } else {
            if entry.newWorktree { newWorktrees.settle(entry.tabId) }
            guard var draft = drafts[entry.tabId] else { return }
            draft.removePrepended(text: entry.text, images: entry.images)
            drafts[entry.tabId] = draft.hasContent ? draft : nil
        }
    }

    private func restore(_ entry: OutboundSends.Entry) {
        if let draft = entry.newThread {
            takeBackNewThread(draft, unsaved: entry.tabId)
        } else {
            restoreUnsent(tabId: entry.tabId, text: entry.text, images: entry.images, newWorktree: entry.newWorktree)
        }
    }

    // With `newWorktree`, the message asked for a new worktree and got none, so where it lands asks for one again.
    private func restoreUnsent(tabId: String, text: String, images: [ImageAttachment], newWorktree: Bool) {
        if tabs.contains(where: { $0.id == tabId }) {
            newWorktrees.waitEnded(tabId, again: newWorktree && !isStarted(tabId))
            editDraft(.thread(tabId)) { $0.prepend(text: text, images: images, skills: skillNames(for: tabId)) }
        } else {
            if newThread == nil { startNewThread() }
            editDraft(.newThread) { $0.prepend(text: text, images: images) }
            if newWorktree { newThread?.newWorktree = true }
            report("That thread was closed. Your message was kept in New Thread.")
        }
    }

    private func isStarted(_ tabId: String) -> Bool { tabSessions[tabId] != nil }

    public func draft(_ target: DraftTarget) -> ComposerDraft {
        switch target {
        case .thread(let tabId): drafts[tabId] ?? ComposerDraft()
        case .newThread: newThread?.message ?? ComposerDraft()
        }
    }

    private func editDraft(_ target: DraftTarget, _ edit: (inout ComposerDraft) -> Void) {
        switch target {
        case .thread(let tabId):
            var draft = drafts[tabId] ?? ComposerDraft()
            edit(&draft)
            drafts[tabId] = draft
        case .newThread:
            guard var draft = newThread?.message else { return }
            edit(&draft)
            newThread?.message = draft
        }
    }

    public func recallPrompt(tabId: String, back: Bool) -> Bool {
        let sent = session(for: tabId).items.compactMap { item -> ComposerDraft.SentPrompt? in
            guard case .user(let id, let text, _, _, _, _, _) = item else { return nil }
            let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return prompt.isEmpty ? nil : ComposerDraft.SentPrompt(id: id, text: prompt)
        }
        var taken = false
        editDraft(.thread(tabId)) { taken = $0.recall(back: back, from: sent, skills: skillNames(for: tabId)) }
        return taken
    }

    // Photos are made to fit the core's limits as they are picked, so the draft only ever holds images it can send.
    public func attachImages(_ sources: [Data], to target: DraftTarget) async {
        guard !sources.isEmpty else { return }
        let fitted = await ImageFitting.attachments(from: sources, used: draft(target).imageBytes)
        editDraft(target) { $0.images += fitted.images.map { DraftImage(attachment: $0) } }
        if fitted.rejected > 0 {
            let megabytes = ImageAttachment.maxMessageBytes / 1024 / 1024
            report(fitted.rejected == 1
                ? "Comet could not add an image. A message can carry \(megabytes) MB of images, and each image must be a photo Comet can read."
                : "Comet could not add \(fitted.rejected) images. A message can carry \(megabytes) MB of images, and each image must be a photo Comet can read.")
        }
    }

    public func removeImage(_ id: UUID, from target: DraftTarget) {
        editDraft(target) { $0.removeImage(id) }
    }

    public func setOpen(_ open: Bool?, id: String, tabId: String) {
        sessions.mutate(tabId) { $0.open[id] = open }
    }

    // The second Escape in a thread stops its agent, as on the Mac. False leaves the key to the field.
    public func pressEscape(tabId: String, at now: ContinuousClock.Instant = .now) -> Bool {
        let session = session(for: tabId)
        guard session.canStop, let tab = tabs.first(where: { $0.id == tabId }) else { return false }
        let first = escaped
        escaped = nil
        if let first, first.tabId == tabId, now - first.at < Self.stopAgain {
            interrupt(tabId: tabId)
        } else {
            escaped = (tabId, now)
            inform("Press Esc again to stop \(session.busy ? tab.agent.displayName : "the subagents").")
        }
        return true
    }

    public func interrupt(tabId: String) {
        if demoMode {
            sessions.mutate(tabId) { s in
                s.busy = false
                for index in s.subagents.indices where s.subagents[index].isRunningTask {
                    s.subagents[index].stop()
                }
            }
            return
        }
        sendOutbound { try OutboundMessage.sessionInterrupt(tabId: tabId) }
    }

    public func forceStop(tabId: String) {
        if demoMode {
            sessions.mutate(tabId) {
                $0.busy = false
                $0.stoppingState = nil
            }
            return
        }
        guard sessions[tabId]?.stoppingState?.unresponsive == true,
              sessions[tabId]?.stoppingState?.forcing == false,
              sendOutbound({ try OutboundMessage.sessionForceStop(tabId: tabId) })
        else { return }
        sessions.mutate(tabId) { $0.stoppingState?.forcing = true }
    }

    public func canStopSubagent(_ subagent: Subagent, in tab: TabInfo) -> Bool {
        subagent.isRunning && (subagent.agent != nil || agent(tab.agent)?.features.contains("stop-subagents") == true)
    }

    public func stopSubagent(tabId: String, id: String) {
        if demoMode {
            sessions.mutate(tabId) { s in
                if let index = s.subagents.firstIndex(where: { $0.id == id }) { s.subagents[index].stop() }
            }
            return
        }
        sendOutbound { try OutboundMessage.tasksStop(tabId: tabId, ids: [id]) }
    }

    // Asks once for the prompt and the items of an earlier task, which the record leaves out. One that failed is asked
    // for again.
    public func loadSubagent(tabId: String, id: String) {
        let session = session(for: tabId)
        guard session.needsLoad(subagent: id) || session.subagentLoads[id]?.error != nil else { return }
        let reqId = "subagent-\(UUID().uuidString.prefix(8))"
        sessions.mutate(tabId) { $0.subagentLoads[id] = .init(reqId: reqId) }
        sendOutbound { try OutboundMessage.subagentLoad(tabId: tabId, id: id, reqId: reqId) }
    }

    public func stopBackgroundCommand(tabId: String, id: String) {
        if demoMode {
            sessions[tabId]?.background.removeAll { $0.id == id }
            return
        }
        sendOutbound { try OutboundMessage.tasksStop(tabId: tabId, ids: [id]) }
    }

    public func clearThread(tabId: String) {
        if demoMode {
            sessions[tabId]?.items = []
            sessions[tabId]?.busy = false
            return
        }
        sendOutbound { try OutboundMessage.threadClear(tabId: tabId) }
    }

    // MARK: - Thread Actions

    // Nil until the thread has a session.
    public func threadActions(for tab: TabInfo) -> ThreadActions? {
        tabSessions[tab.id].map { ThreadActions(sessionId: $0.sessionId, agent: agent(tab.agent)) }
    }

    public func messageActions(tabId: String, messageId: String) -> MessageActions? {
        guard tabSessions[tabId] != nil, let tab = tabs.first(where: { $0.id == tabId }) else { return nil }
        return session(for: tabId).messageActions(messageId, agent: agent(tab.agent))
    }

    public func rewindQuestion(tabId: String, messageId: String) -> RewindQuestion? {
        guard let tab = tabs.first(where: { $0.id == tabId }) else { return nil }
        return session(for: tabId).rewindQuestion(messageId, agent: agent(tab.agent), name: agentName(tab.agent), inGitRepo: spaces[tab.project] != nil)
    }

    public func renameThread(tabId: String, title: String) {
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        if demoMode { return handleIncoming(.tabTitle(tabId: tabId, title: name)) }
        ask { try OutboundMessage.threadRename(tabId: tabId, title: name) }
    }

    public func forkThread(tabId: String, from messageId: String? = nil) {
        if demoMode { return forkDemoThread(tabId: tabId, from: messageId) }
        ask { try OutboundMessage.threadFork(tabId: tabId, messageId: messageId) }
    }

    public func rewindThread(tabId: String, to messageId: String, restoreFiles: Bool) {
        let items = session(for: tabId).items
        guard let at = items.firstIndex(where: { $0.id == messageId }), case .user(_, let text, let images, _, _, _, _) = items[at] else { return }
        if !demoMode {
            guard ask({ try OutboundMessage.threadRewind(tabId: tabId, messageId: messageId, restoreFiles: restoreFiles) }) else { return }
        }
        askedRewinds.removeAll { $0.tabId == tabId && $0.messageId == messageId }
        askedRewinds.append(AskedRewind(tabId: tabId, messageId: messageId, text: text, images: images, earlier: Set(items[..<at].map(\.id))))
        if demoMode {
            handleIncoming(.threadRewound(tabId: tabId, messageId: messageId))
            sessions.mutate(tabId) { $0.cut(from: messageId) }
        }
    }

    private func returnRewound(_ asked: AskedRewind) {
        askedRewinds.removeAll { $0.tabId == asked.tabId }
        editDraft(.thread(asked.tabId)) { $0.append(text: asked.text, images: asked.images, skills: skillNames(for: asked.tabId)) }
    }

    // The core rewinds also when the phone that asked is gone by then. So the first history on the next connection says
    // whether it did: the thread ends before the message. A thread cleared or replaced meanwhile has none of its items.
    private func settleRewinds(tabId: String, with history: [ThreadItem]) {
        let ids = Set(history.map(\.id))
        let gone = askedRewinds.filter {
            $0.tabId == tabId && $0.unanswered && !ids.contains($0.messageId) && ($0.earlier.isEmpty ? ids.isEmpty : !ids.isDisjoint(with: $0.earlier))
        }
        // One the core refused may have asked for a later message, which the rewind then took too.
        if let done = gone.min(by: { $0.earlier.count < $1.earlier.count }) { returnRewound(done) }
        askedRewinds.removeAll { $0.tabId == tabId && $0.unanswered }
    }

    // The tab stays, as on the Mac. The core empties it and gives it the name of a new one. It refuses if the tab no
    // longer shows the thread the user was asked about.
    public func deleteThread(tabId: String, sessionId: String) {
        if demoMode {
            tabSessions[tabId] = nil
            handleIncoming(.sessionHistory(tabId: tabId, items: [], context: nil, rows: nil))
            return handleIncoming(.tabTitle(tabId: tabId, title: NewThreadDraft.untitled))
        }
        guard ask({ try OutboundMessage.threadDelete(tabId: tabId, sessionId: sessionId) }), !coreFeatures.contains(CometProtocol.deleteRetitles) else { return }
        handleIncoming(.tabTitle(tabId: tabId, title: NewThreadDraft.untitled))
        saveTabs()
    }

    @discardableResult
    func ask(_ message: @escaping () throws -> String) -> Bool {
        guard !demoMode else { return false }
        guard connectionState.isConnected else {
            report(Self.unreachable)
            return false
        }
        return sendOutbound(message)
    }

    private func forkDemoThread(tabId: String, from messageId: String?) {
        guard let source = tabs.first(where: { $0.id == tabId }), let running = tabSessions[tabId] else { return }
        let id = "demo-fork-\(UUID().uuidString.prefix(8))"
        handleIncoming(.threadForked(tabId: tabId, agent: source.agent, threadId: id, title: "\(source.title) (fork)", project: nil))
        guard let fork = lastOpened?.tabId else { return }
        var copy = session(for: tabId)
        if let messageId, let next = copy.userMessage(after: messageId) { copy.cut(from: next) }
        copy.forkedFrom = ForkSource(id: running.sessionId, agent: source.agent)
        sessions[fork] = copy
        demoPastThreads[source.project, default: []].append(ThreadSummary(id: running.sessionId, agent: source.agent, title: source.title, updatedAt: 0, project: source.project))
        loadPastThreads(project: source.project)
    }

    // The list of the thread's project, which the core also sends after a thread changes. Nil while no list holds it.
    public func forkSource(of tab: TabInfo) -> ThreadSummary? {
        guard let source = session(for: tab.id).forkedFrom else { return nil }
        return pastThreadLists[tab.project]?.threads.first { $0.id == source.id && $0.agent == source.agent ?? tab.agent }
    }

    public func openForkSource(of tab: TabInfo) {
        if let source = forkSource(of: tab), let opened = openPastThread(source) { lastOpened = OpenedTab(tabId: opened) }
    }

    public func loadForkSource(of tab: TabInfo) {
        let phase = pastThreadLists[tab.project]?.phase
        guard session(for: tab.id).forkedFrom != nil, forkSource(of: tab) == nil, phase != .loading, phase != .loaded else { return }
        loadPastThreads(project: tab.project)
    }

    public func answerPermission(tabId: String, requestId: String, answer: PermissionAnswer) {
        if !demoMode {
            guard sendOutbound({ try OutboundMessage.permissionAnswer(tabId: tabId, requestId: requestId, answer: answer) }) else { return }
        }
        if sessions[tabId] != nil {
            sessions.mutate(tabId) { s in
                for idx in s.items.indices {
                    if case .permission(let id, let req, let tool, let kind, let detail, let reason, let allowSession, _) = s.items[idx],
                       req == requestId
                    {
                        s.items[idx] = .permission(id: id, requestId: req, tool: tool, kind: kind, detail: detail, reason: reason, allowSession: allowSession, answered: true)
                    }
                }
            }
        }
        if demoMode {
            if answer == .cancel { sessions[tabId]?.busy = false }
            let label = switch answer {
            case .cancel: "Stopped command"
            case .decline: "Declined command"
            case .allow, .allowSession: "Ran bun test · 120 pass"
            }
            sessions[tabId]?.items.append(.tool(
                id: UUID().uuidString,
                name: "Bash",
                summary: "Ran approved command",
                file: nil,
                edits: nil,
                result: ToolResult(output: "120 pass, 0 fail (184ms)", isError: false, stopped: answer == .cancel ? true : nil),
                kind: "command",
                label: label
            ))
        }
    }

    public func questionDraft(for requestId: String) -> QuestionDraft {
        questionDrafts[requestId] ?? QuestionDraft()
    }

    public func setQuestionDraft(_ draft: QuestionDraft, for requestId: String) {
        questionDrafts[requestId] = draft
    }

    private func pruneQuestionDrafts() {
        guard !questionDrafts.isEmpty else { return }
        let ids = Set(tabs.map(\.id))
        awaitedQuestions = awaitedQuestions.filter { ids.contains($0.value) }
        let kept = ids.reduce(into: Set(awaitedQuestions.keys)) { $0.formUnion(openQuestions(tabId: $1)) }
        if questionDrafts.keys.contains(where: { !kept.contains($0) }) {
            questionDrafts = questionDrafts.filter { kept.contains($0.key) }
        }
    }

    private func openQuestions(tabId: String) -> [String] {
        (sessions[tabId]?.items ?? []).compactMap { item in
            if case .question(_, let requestId, _, let answered) = item, answered != true { requestId } else { nil }
        }
    }

    public func answerQuestion(tabId: String, requestId: String, answers: [String: String]?) {
        if !demoMode {
            guard sendOutbound({ try OutboundMessage.questionAnswer(tabId: tabId, requestId: requestId, answers: answers) }) else { return }
        }
        questionDrafts.removeValue(forKey: requestId)
        if sessions[tabId] != nil {
            sessions.mutate(tabId) { s in
                for idx in s.items.indices {
                    if case .question(let id, let req, let questions, _) = s.items[idx], req == requestId {
                        s.items[idx] = .question(id: id, requestId: req, questions: questions, answered: true)
                    }
                }
            }
        }
    }

    public func modelChoice(for tab: TabInfo) -> ModelChoice {
        ModelChoice(agent: tab.agent, model: tab.model, effort: tab.effort, fast: tab.fast, permissionMode: tab.permissionMode)
    }

    // The model a tab runs and its effort, as the composer's chip and the Space sheet name them.
    public func modelLabel(for tab: TabInfo) -> (name: String, effort: String?) {
        let option = agent(tab.agent, in: tab.project)?.model(tab.model)
        return (option?.name ?? tab.model, modelChoice(for: tab).shownEffort(of: option).map(ModelOption.effortLabel))
    }

    // A model of another agent hands the thread over, which the core does when the saved tab names a new agent.
    // The core refuses that while the turn or a delegated task runs, so the thread keeps its agent until they stop.
    public func pickModel(tabId: String, agent: AgentId, model: String) {
        guard let tab = tabs.first(where: { $0.id == tabId }), let info = self.agent(agent, in: tab.project) else { return }
        if agent != tab.agent && session(for: tabId).canStop { return }
        guard let next = modelChoice(for: tab).picking(model, on: info, defaults: settings?.agents[agent.rawValue]) else { return }
        applyChoice(next, to: tabId)
    }

    public func setEffort(tabId: String, _ effort: String?) {
        guard let tab = tabs.first(where: { $0.id == tabId }) else { return }
        var next = modelChoice(for: tab)
        next.effort = effort
        applyChoice(next, to: tabId)
    }

    public func setFast(tabId: String, _ fast: Bool) {
        guard let tab = tabs.first(where: { $0.id == tabId }) else { return }
        var next = modelChoice(for: tab)
        next.fast = fast
        applyChoice(next, to: tabId)
    }

    public func isFast(for tab: TabInfo) -> Bool {
        modelChoice(for: tab).isFast(of: agent(tab.agent, in: tab.project)?.model(tab.model))
    }

    public func setPermissionMode(tabId: String, _ mode: PermissionMode) {
        guard let tab = tabs.first(where: { $0.id == tabId }) else { return }
        var next = modelChoice(for: tab)
        next.permissionMode = mode
        applyChoice(next, to: tabId)
    }

    private func applyChoice(_ choice: ModelChoice, to tabId: String) {
        guard let idx = tabs.firstIndex(where: { $0.id == tabId }) else { return }
        var nextTabs = tabs
        nextTabs[idx].agent = choice.agent
        nextTabs[idx].model = choice.model
        nextTabs[idx].effort = choice.effort
        nextTabs[idx].fast = choice.fast
        nextTabs[idx].permissionMode = choice.permissionMode
        if !demoMode {
            let active = coreActiveTabId
            guard sendOutbound({ try OutboundMessage.tabsSave(tabs: nextTabs, active: active) }) else { return }
        }
        tabs = nextTabs
    }

    // Skills come from the agent, so they are asked for each time the list opens, as on the Mac.
    public func requestSkills(project: String) {
        if !demoMode { sendOutbound { try OutboundMessage.projectGet(project: project, part: "skills") } }
    }

    // Asked for with a project's first read, and as the picker opens, since the project's config may have changed.
    public func requestModels(project: String) {
        guard !demoMode, coreFeatures.contains(CometProtocol.projectModels) else { return }
        sendOutbound { try OutboundMessage.projectGet(project: project, part: "models") }
    }

    public func commandSections(project: String, agent id: AgentId, commands: [CometCommand], trigger: ComposerTrigger) -> [CommandSection] {
        let runsSkills = agent(id)?.features.contains("slash-commands") == true
        let skills = runsSkills ? skills(project: project, agent: id) : []
        let own = trigger.startsMessage ? commands : []
        return CommandList.sections(commands: own, skills: skills, query: trigger.query, projectName: self.project(project).name)
    }

    public func skills(project: String, agent: AgentId) -> [Skill] {
        projectSkills[project]?[agent] ?? []
    }

    private func skillNames(for tabId: String) -> Set<String> {
        guard let tab = tabs.first(where: { $0.id == tabId }) else { return [] }
        return Set(skills(project: tab.project, agent: tab.agent).map(\.name))
    }

    public func searchFiles(project: String, query: String, for place: FileSearchPlace = .message) {
        guard let request = fileSearches[place]?.ask(project: project, query: query) else { return }
        if demoMode {
            let paths = (demoFiles[project] ?? []).filter { FileSearch.holds($0, query) }
            fileSearches[place]?.take(project: project, query: query, paths: paths, reqId: request.reqId)
            return
        }
        sendFileSearch(request)
    }

    private func sendFileSearch(_ request: FileSearch.Request) {
        sendOutbound { try OutboundMessage.filesSearch(project: request.project, query: request.query, reqId: request.reqId) }
    }

    public func fileResults(project: String, query: String, for place: FileSearchPlace = .message) -> FileResults {
        fileSearches[place, default: FileSearch(place)].results(project: project, query: query)
    }

    public func sendQueued(tabId: String, id: String) {
        if !demoMode { sendOutbound { try OutboundMessage.queueSend(tabId: tabId, id: id) } }
    }

    // The core answers a known id with the new queue, and an id it no longer holds with nothing. So the row goes now.
    @discardableResult
    public func removeQueued(tabId: String, id: String) -> Bool {
        if !demoMode {
            guard sendOutbound({ try OutboundMessage.queueRemove(tabId: tabId, id: id) }) else { return false }
        }
        sessions[tabId]?.queued.removeAll { $0.id == id }
        if sessions[tabId]?.queued.isEmpty == true { sessions[tabId]?.queueHeld = false }
        return true
    }

    public func editQueued(tabId: String, message: QueuedMessage) {
        guard canSend, !message.task else { return }
        let combined = draft(.thread(tabId)).images.map(\.attachment) + message.images
        guard checkImageBudget(combined) else { return }
        guard removeQueued(tabId: tabId, id: message.id) else { return }
        editDraft(.thread(tabId)) { $0.append(text: message.text, images: message.images, skills: skillNames(for: tabId)) }
    }

    public func resumeQueue(tabId: String) {
        if demoMode {
            sessions[tabId]?.queueHeld = false
            return
        }
        sendOutbound { try OutboundMessage.queueResume(tabId: tabId) }
    }

    // MARK: - Space, Commands and Review

    // The Space sheet reads the project afresh each time it opens. The core pushes a new Space after a turn only while
    // the project is in the Mac's front tab, so the one read when the phone connected can be out of date.
    public func refreshProject(_ project: String) {
        guard !demoMode else { return }
        fetchedSpaces.insert(project)
        readSpace(project)
        readCommands(project)
        requestModels(project: project)
    }

    private func readCommands(_ project: String) {
        sendOutbound { try OutboundMessage.projectGet(project: project, part: "commands") }
    }

    public func commandEntries(project: String) -> [CommandEntry] {
        CommandEntry.entries(self[commands: project].items ?? [])
    }

    public func runCommands(project: String, ids: [String]) {
        if demoMode { return setDemoRun(.running, project: project, ids: ids) }
        sendOutbound { try OutboundMessage.commandsRun(project: project, ids: ids) }
    }

    public func stopCommands(project: String, ids: [String]) {
        if demoMode { return setDemoRun(.exited, project: project, ids: ids) }
        sendOutbound { try OutboundMessage.commandsStop(project: project, ids: ids) }
    }

    private func setDemoRun(_ run: CommandRun, project: String, ids: [String]) {
        guard var commands = self[commands: project].items else { return }
        for index in commands.indices where ids.contains(commands[index].id) {
            commands[index].run = run
        }
        takeCommands(commands, project: project)
    }

    // A review of the scope already shown stays on screen while the core checks it, and the core answers `unchanged`
    // when its rev still holds, as the Mac app's review pane asks.
    public func requestReview(tabId: String, scope: ReviewScope) {
        let reqId = "review-\(UUID().uuidString.prefix(8))"
        let shown = reviews[tabId].flatMap { $0.scope == scope ? $0 : nil }
        var review = shown ?? ReviewState(scope: scope, phase: .loading, files: [], dir: "", rev: nil, reqId: reqId)
        review.reqId = reqId
        if case .failed = review.phase { review.phase = .loading }
        reviews[tabId] = review
        if demoMode { return answerDemoReview(tabId: tabId) }
        sendOutbound { try OutboundMessage.reviewGet(tabId: tabId, scope: scope, rev: shown?.rev, reqId: reqId) }
    }

    public func reviewScope(for tabId: String, default fallback: ReviewScope) -> ReviewScope {
        reviewScopes[tabId] ?? fallback
    }

    public func setReviewScope(_ scope: ReviewScope, for tabId: String) {
        reviewScopes[tabId] = scope
    }

    // A watched review loads again when its thread moves and after a reconnect.
    public func watchReview(token: UUID, tabId: String, scope: ReviewScope) {
        watchedReviews[token] = (tabId, scope)
        requestReview(tabId: tabId, scope: scope)
    }

    public func unwatchReview(token: UUID) {
        watchedReviews.removeValue(forKey: token)
    }

    // Two views can watch one tab while one replaces the other. The scope last asked for is the one on screen.
    private func watchedScope(tabId: String) -> ReviewScope? {
        let scopes = watchedReviews.values.filter { $0.tabId == tabId }.map(\.scope)
        return scopes.first { $0 == reviews[tabId]?.scope } ?? scopes.first
    }

    private func answerDemoReview(tabId: String) {
        let project = tabs.first { $0.id == tabId }?.project ?? ""
        switch demoReview {
        case .changes:
            reviews[tabId]?.files = demoReviews[project] ?? []
            reviews[tabId]?.dir = project
            reviews[tabId]?.phase = .loaded
        case .empty:
            reviews[tabId]?.files = []
            reviews[tabId]?.phase = .loaded
        case .loading:
            break
        case .failed:
            reviews[tabId]?.phase = .failed("Review could not read the changes. git diff exited with code 128: fatal: unable to read tree 3f2a91c")
        }
    }

    public func file(project: String, path: String) -> FileRead? {
        files.first { $0.project == project && $0.path == path }
    }

    // A file already read stays on screen while the core reads it again.
    public func loadFile(project: String, path: String) {
        var read = file(project: project, path: path) ?? FileRead(project: project, path: path)
        let reqId = "file-\(UUID().uuidString.prefix(8))"
        read.reqId = reqId
        if case .failed = read.phase { read.phase = .loading }
        if demoMode {
            read.phase = .loaded(DemoFixture.file(path), stamp: nil)
        } else if !connectionState.isConnected, read.phase == .loading {
            read.phase = .failed(Self.unreachable)
        }
        files.removeAll { $0.project == project && $0.path == path }
        files = files.suffix(Self.keptFiles - 1) + [read]
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.fileFind(project: project, path: path, reqId: reqId) }
    }

    @discardableResult
    private func answerFile(_ reqId: String?, _ change: (inout FileRead) -> Void) -> Bool {
        guard let reqId, let index = files.firstIndex(where: { $0.reqId == reqId }) else { return false }
        files[index].reqId = nil
        change(&files[index])
        return true
    }

    public func browseFolder(path: String? = nil) {
        let reqId = "fs-\(UUID().uuidString.prefix(8))"
        folderRequest = (path, reqId)
        fsError = nil
        if demoMode {
            let path = path ?? macHome
            fsPath = path
            fsParent = path == "/" ? nil : (path as NSString).deletingLastPathComponent
            fsEntries = demoFolders[path] ?? []
            if demoLocked.contains(path) { fsError = "EPERM: operation not permitted, scandir '\(path)'" }
            return
        }
        fsLoading = true
        sendOutbound { try OutboundMessage.fsList(path: path, reqId: reqId) }
    }

    public func retryFolder() {
        browseFolder(path: folderRequest?.path)
    }

    // MARK: - Saved Drafts

    // Demo mode keeps the saved drafts as they were, and leaving it brings them back.
    private func draftsChanged() {
        guard !demoMode, savedDraftsNow != lastSavedDrafts else { return }
        draftSave?.cancel()
        draftSave = Task { [weak self] in
            try? await Task.sleep(for: Self.draftSaveDelay)
            guard !Task.isCancelled else { return }
            self?.saveDrafts()
        }
    }

    // The app saves at once as it goes to the background, where iOS may end it.
    public func saveDrafts() {
        draftSave?.cancel()
        draftSave = nil
        let now = savedDraftsNow
        guard !demoMode, now != lastSavedDrafts else { return }
        draftStore.save(now)
        lastSavedDrafts = now
    }

    private var savedDraftsNow: SavedDrafts {
        SavedDrafts(
            threads: drafts.compactMapValues(SavedDraft.init),
            newThread: newThread.map { draft in SavedDraft(draft.message).map { SavedNewThread(project: draft.project, message: $0, newWorktree: draft.newWorktree) } } ?? savedNewThread,
            newWorktrees: newWorktrees.chosen
        )
    }

    private func restoreDrafts() {
        draftSave?.cancel()
        draftSave = nil
        let saved = demoMode ? SavedDrafts() : draftStore.load()
        if !demoMode { lastSavedDrafts = saved }
        savedNewThread = saved.newThread
        newWorktrees = NewWorktrees(chosen: saved.newWorktrees ?? [])
        drafts = saved.threads.mapValues(\.draft)
        newThread = nil
    }

    private func forgetSavedDrafts() {
        draftSave?.cancel()
        draftSave = nil
        draftStore.save(SavedDrafts())
        lastSavedDrafts = SavedDrafts()
    }

    // MARK: - Plan Usage

    // The core reads each agent's usage again and sends only what changed.
    public func refreshPlanUsage() {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.usageGet() }
    }

    public var planUsageAgents: [AgentInfo] { agents.filter(\.showsPlanUsage) }

    // The fullest limit of any agent, as Settings' Usage row shows it. Nil while no agent reports usage.
    public var highestPlanUsage: Double? {
        agents.flatMap { $0.usage?.windows ?? [] }.map(\.percent).max()
    }

    // MARK: - Past Threads

    // Each look at the list asks again. The last list stays while the new one loads.
    public func loadPastThreads(project: String) {
        guard connectionState.isConnected else { return }
        if demoMode {
            pastThreadLists[project] = switch demoPastThreadsAnswer {
            case .listed: PastThreads(phase: .loaded, threads: demoPastThreads[project] ?? [])
            case .empty: PastThreads(phase: .loaded)
            case .loading: PastThreads(phase: .loading)
            case .failed: PastThreads(phase: .failed("Comet could not list the threads of \(self.project(project).name)."))
            }
            return
        }
        let reqId = "threads-\(UUID().uuidString.prefix(8))"
        var list = pastThreadLists[project] ?? PastThreads()
        list.phase = .loading
        pastThreadLists[project] = list
        pastThreadRequests[project] = reqId
        sendOutbound { try OutboundMessage.projectGet(project: project, part: "threads", reqId: reqId) }
    }

    // The projects of the open threads and the recent projects, which the search looks through, as on the Mac.
    public func loadPastThreadsForSearch() {
        for project in searchedProjects { loadPastThreads(project: project) }
    }

    // A thread open in a tab is not a past thread. It is one again once its tab closes.
    public func pastThreads(project: String) -> PastThreads {
        var list = pastThreadLists[project] ?? PastThreads()
        list.threads = list.threads.filter { tab(running: $0) == nil }
        return list
    }

    public func pastThreadSections(project: String, now: Date = Date(), calendar: Calendar = .current) -> [PastThreadSection] {
        PastThreadSection.sections(pastThreads(project: project).threads, now: now, calendar: calendar)
    }

    // Two worktrees of one repo list the same threads, so a thread shows once. An empty query matches nothing.
    public func searchPastThreads(_ query: String) -> PastThreadSearch {
        let q = ThreadMatch.normalized(query)
        let phases = searchedProjects.map { pastThreadLists[$0]?.phase }
        let loading = phases.contains(.loading)
        let failed = phases.contains { if case .failed = $0 { true } else { false } }
        let notAsked = phases.contains { $0 == nil || $0 == .notAsked }
        guard !q.isEmpty else { return PastThreadSearch(threads: [], loading: loading, failed: failed, notAsked: notAsked) }
        var seen = Set<String>()
        var found: [ThreadSummary] = []
        for project in searchedProjects {
            for thread in pastThreads(project: project).threads
            where ThreadMatch.matches(
                q,
                title: thread.title,
                projectName: self.project(thread.project).name,
                branch: thread.branch,
                prNumber: thread.pr?.number,
                prTitle: thread.pr?.title,
                prURL: thread.pr?.url
            ) && seen.insert("\(thread.agent.rawValue)\n\(thread.id)").inserted {
                found.append(thread)
            }
        }
        return PastThreadSearch(threads: found.sorted { $0.updatedAt > $1.updatedAt }, loading: loading, failed: failed, notAsked: notAsked)
    }

    // Inside one project every thread has the project's name, so only the title and the branch count.
    public func searchPastThreads(_ query: String, project: String) -> [ThreadSummary] {
        let q = ThreadMatch.normalized(query)
        guard !q.isEmpty else { return [] }
        return pastThreads(project: project).threads
            .filter {
                ThreadMatch.matches(
                    q,
                    title: $0.title,
                    projectName: "",
                    branch: $0.branch,
                    prNumber: $0.pr?.number,
                    prTitle: $0.pr?.title,
                    prURL: $0.pr?.url
                )
            }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    private var searchedProjects: [String] {
        var seen = Set<String>()
        return (tabs.map(\.project) + recentProjects).filter { seen.insert($0).inserted }
    }

    public func tab(running thread: ThreadSummary) -> TabInfo? {
        tabs.first { tab in
            guard let open = tabSessions[tab.id] else { return false }
            return open.sessionId == thread.id && (open.agent ?? tab.agent) == thread.agent
        }
    }

    // Returns the tab at once. Its history comes in pages, as an open thread's does, and a failed resume shows the
    // thread's error with Retry. The Mac's front tab stays as it is. With no connection it opens nothing and says so.
    public func openPastThread(_ thread: ThreadSummary) -> String? {
        open(thread, at: tabs.endIndex)
    }

    private func open(_ thread: ThreadSummary, at index: Int) -> String? {
        if let open = tab(running: thread) { return open.id }
        guard connectionState.isConnected else {
            report(Self.unreachable)
            return nil
        }
        let choice = ModelChoice.starting(on: thread.agent, info: agent(thread.agent, in: thread.project), defaults: settings?.agents[thread.agent.rawValue])
        let tab = TabInfo(
            id: UUID().uuidString.lowercased(),
            title: thread.shownTitle,
            project: thread.project,
            agent: choice.agent,
            model: choice.model,
            effort: choice.effort,
            fast: choice.fast,
            permissionMode: choice.permissionMode
        )
        tabs.insert(tab, at: index)
        tabSessions[tab.id] = (thread.id, thread.agent)
        if demoMode {
            sessions[tab.id] = DemoFixture.pastSession(thread)
        } else {
            sessions[tab.id] = TabSessionState()
            resumes[tab.id] = (thread.agent, thread.id, nil, false)
            sendResume(tab.id, saving: true)
        }
        return tab.id
    }

    // MARK: - Plugins

    public func sendPluginEvent(plugin: String, handler: Int, args: [JSONValue] = []) {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.pluginEvent(plugin: plugin, handler: handler, args: args) }
    }

    // The core learns of the tab before it opens the setup there.
    @discardableResult
    public func openSetup(project: String, setupId: String, title: String) -> String? {
        guard connectionState.isConnected || demoMode else { return nil }
        let agent = settings?.threads.agent ?? .claude
        let choice = ModelChoice.starting(on: agent, info: self.agent(agent, in: project), defaults: settings?.agents[agent.rawValue])
        let tab = TabInfo(
            id: UUID().uuidString.lowercased(),
            title: title,
            project: project,
            agent: choice.agent,
            model: choice.model,
            effort: choice.effort,
            fast: choice.fast,
            permissionMode: choice.permissionMode
        )
        tabs.append(tab)
        sessions.mutate(tab.id) { $0.history = .loaded }
        if !demoMode {
            plugins.markOpening(setup: setupId, in: tab.id)
            let snapshot = tabs, active = coreActiveTabId
            sendOutbound(
                { try OutboundMessage.tabsSave(tabs: snapshot, active: active) },
                { try OutboundMessage.setupOpen(tabId: tab.id, setup: setupId) }
            )
        }
        return tab.id
    }

    public func openPluginPanel(tabId: String, panel: String, params: [String: JSONValue] = [:]) {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.panelOpen(tabId: tabId, panel: panel, params: params) }
    }

    public func closePluginPanel(tabId: String, id: String) {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.panelClose(tabId: tabId, id: id) }
    }

    public func runPluginCommand(tabId: String, command: String, input: String? = nil) {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.pluginCommand(tabId: tabId, command: command, input: input) }
    }

    public func reloadPlugins() {
        guard !demoMode else { return }
        sendOutbound { try OutboundMessage.pluginsReload() }
    }

    public func setPluginVisible(tabId: String?, views: [String]) {
        guard !demoMode else { return }
        if let last = lastPluginVisible, last.tabId == tabId, last.views == views { return }
        lastPluginVisible = (tabId, views)
        sendOutbound { try OutboundMessage.layoutVisible(tabId: tabId, views: views) }
    }

    public static func normalizedAssetPath(_ source: String) -> String {
        if let url = URL(string: source), url.isFileURL { return url.path }
        return source.removingPercentEncoding ?? source
    }

    // A project's icon is named by its path on disk, and an image in a reply or a plugin by a link.
    private static func assetRequest(_ kind: AssetKind, project: String?, path: String) -> AssetRequest {
        let path = kind == .image ? normalizedAssetPath(path) : path
        return AssetRequest(key: AssetStore.key(kind, project: project, path: path), kind: kind, project: project, path: path)
    }

    public func imageAssetState(kind: AssetKind = .image, project: String?, path: String) -> ImageAssetState {
        let key = Self.assetRequest(kind, project: project, path: path).key
        if let (attachment, generation) = assets.ready(forKey: key) {
            return .ready(attachment, generation: generation)
        }
        if assets.isMissing(forKey: key) || demoMode || !connectionState.isConnected {
            return .unavailable
        }
        return .loading
    }

    public func retainImageAsset(kind: AssetKind = .image, project: String?, path: String) {
        guard !demoMode else { return }
        let request = Self.assetRequest(kind, project: project, path: path)
        sendAssetRequests(assets.retain(request: request, canFetch: connectionState.isConnected))
    }

    public func releaseImageAsset(kind: AssetKind = .image, project: String?, path: String) {
        assets.release(key: Self.assetRequest(kind, project: project, path: path).key)
    }

    public func markImageAssetUndecodable(kind: AssetKind = .image, project: String?, path: String) {
        assets.markUndecodable(key: Self.assetRequest(kind, project: project, path: path).key)
    }

    // Every request the asset store hands out must come here. It holds the one in-flight slot until its reply, or
    // until the next connection resets it.
    private func sendAssetRequests(_ requests: [AssetRequest]) {
        guard !demoMode, connectionState.isConnected, !requests.isEmpty else { return }
        for request in requests {
            sendOutbound { try OutboundMessage.assetGet(key: request.key, kind: request.kind.rawValue, project: request.project, path: request.path) }
        }
    }

    // MARK: - Demo Mode

    // The pairing stays saved, and leaving the demo connects to the Mac again.
    public func enableDemoMode(worstCase: Bool = false, thread: DemoThread? = nil, models: DemoModels = .standard, review: DemoReview = .changes, pastThreads: DemoPastThreads = .listed, shown: Bool = true, plugins: Bool = false) {
        Task { await transport?.disconnect() }
        saveDrafts()
        demoMode = true
        demoShown = shown
        resetRuntimeState()
        let demo = DemoFixture(worstCase: worstCase, now: Date(), thread: thread, models: models)
        connectionState = .connected(demo.mac)
        recentProjects = demo.recentProjects
        tabs = demo.tabs
        spaces = demo.spaces
        tabBranches = demo.tabBranches
        sessions.replace(with: demo.sessions)
        agents = demo.agents
        settings = demo.settings
        mcpServers.take(DemoSettings.mcpServers)
        skillLibrary.take(DemoSettings.skills)
        pluginLibrary.take(DemoSettings.plugins)
        projectSkills = demo.skills
        for (project, commands) in demo.commands { takeCommands(commands, project: project) }
        demoReviews = demo.reviews
        demoReview = review
        demoFiles = demo.files
        demoFolders = demo.folders
        demoLocked = demo.lockedFolders
        demoPastThreads = demo.pastThreads
        demoPastThreadsAnswer = pastThreads
        macHome = demo.home
        for tab in tabs where !NewThreadDraft.isUntitled(tab.title) { tabSessions[tab.id] = ("demo-\(tab.id)", nil) }
        if plugins {
            PluginDemoFixture.populate(into: self, project: demo.recentProjects.dropFirst().first ?? demo.recentProjects.first ?? "", now: Date())
        }
    }

    public func exitDemoMode() {
        demoMode = false
        demoShown = false
        resetRuntimeState()
        if let mac = credentials.loadPairedMac() {
            connectionState = .connectingToMac(mac)
            connectAuth(mac: mac)
        } else {
            connectionState = .unpaired
        }
    }

    // MARK: - Event Handling (Internal for testability)

    public func handleIncoming(_ message: IncomingMessage) {
        switch message {
        case .settings(let s):
            settings = s
            macColorTheme = s.colorTheme

        case .recent(let projects):
            recentProjects = projects

        case .tabs(let nextTabs, let active):
            tabs = nextTabs
            coreActiveTabId = active
            let ids = Set(nextTabs.map(\.id))
            tabSessions = tabSessions.filter { ids.contains($0.key) }
            newWorktrees.keep(ids)
            resumes = resumes.filter { ids.contains($0.key) }
            askedRewinds.removeAll { !ids.contains($0.tabId) }
            plugins.prune(keepingTabIds: ids)
            fetchedLayouts.formIntersection(ids)
            if drafts.keys.contains(where: { !ids.contains($0) }) {
                drafts = drafts.filter { ids.contains($0.key) }
            }
            watchedReviews = watchedReviews.filter { ids.contains($0.value.tabId) }
            reviewScopes = reviewScopes.filter { ids.contains($0.key) }
            diffComments = diffComments.filter { ids.contains($0.key) }
            pruneQuestionDrafts()
            // The thread on screen loads before the rest is asked for.
            if reloadViewedOnTabs {
                reloadViewedOnTabs = false
                if let viewed = nextTabs.first(where: { $0.id == viewedTabId }) {
                    if session(for: viewed.id).history != .loaded { requestHistory(viewed.id) }
                    // The core tells only the clients it has of a change to a project's commands.
                    readCommands(viewed.project)
                }
            }
            for tabId in outboundSends.reconcileTabs(presentIds: ids) where tabId != viewedTabId && session(for: tabId).history != .loaded {
                requestHistory(tabId)
            }
            if reloadWatchedReviewsOnTabs {
                reloadWatchedReviewsOnTabs = false
                for tabId in Set(watchedReviews.values.map(\.tabId)) {
                    guard let scope = watchedScope(tabId: tabId) else { continue }
                    reviews[tabId]?.rev = nil
                    requestReview(tabId: tabId, scope: scope)
                }
            }
            for tab in nextTabs {
                requestSpaceIfNeeded(tab.project)
                requestLayoutIfNeeded(tab.id)
                requestProjectPluginsIfNeeded(tab.project)
            }
            if !fetchedSetups { requestSetups() }
            openTappedTab()

        case .agents(let list):
            agents = list

        case .agentPatch(let patch):
            guard let idx = agents.firstIndex(where: { $0.id == patch.id }) else { break }
            patch.apply(to: &agents[idx])

        case .projectSpace(let project, let space):
            branchNotices.restoring.remove(project)
            if let space {
                spaces[project] = space
                // The list groups a worktree under its main project, which may have no tab of its own.
                if let main = space.worktree?.main { requestProjectPluginsIfNeeded(main) }
            } else {
                spaces.removeValue(forKey: project)
                // Git makes no worktree of a folder that is no repo.
                if newThread?.project == project { newThread?.newWorktree = false }
            }
            answerBranchCheck(project)

        case .projectSkills(let project, let skills):
            projectSkills[project] = skills

        case .projectModels(let project, let models):
            projectModels[project] = models

        case .projectCommands(let project, let commands):
            takeCommands(commands, project: project)

        case .projectIcons(let project, let icons):
            iconSearches[project]?.state = .found(icons)

        // The core also sends a list nobody asked for, after a thread changes.
        case .projectThreads(let project, let threads):
            pastThreadLists[project] = PastThreads(phase: .loaded, threads: threads)
            pastThreadRequests.removeValue(forKey: project)

        case .projectPlugins(let project, let list):
            plugins.setContributions(project: project, plugins: list)

        case .setups(let list):
            plugins.setSetups(list)

        case .layout(let tabId, let layout):
            plugins.setLayout(tabId: tabId, layout: layout)

        case .pluginOps(let plugin, let ops, let reset):
            plugins.applyOps(plugin: plugin, ops: ops, reset: reset)

        case .panelShow(let tabId, let id):
            plugins.showPanel(tabId: tabId, id: id)

        case .threadSession(let tabId, let sessionId, let agent):
            tabSessions[tabId] = sessionId.map { ($0, agent) }
            if sessionId != nil { newWorktrees.settle(tabId) }
            if let resume = resumes[tabId], resume.threadId == sessionId { resumes[tabId]?.bound = true }

        case .threadForked(let tabId, let agent, let threadId, let title, let project):
            guard let source = tabs.firstIndex(where: { $0.id == tabId }) else { break }
            let fork = ThreadSummary(id: threadId, agent: agent, title: title, updatedAt: 0, project: project ?? tabs[source].project)
            if let opened = open(fork, at: source + 1) { lastOpened = OpenedTab(tabId: opened) }

        case .threadRewound(let tabId, let messageId):
            guard let asked = askedRewinds.first(where: { $0.tabId == tabId && $0.messageId == messageId }) else { break }
            returnRewound(asked)

        case .review(let tabId, let scope, let dir, let files, let rev, let unchanged, let reqId):
            guard var review = reviews[tabId], review.scope.rawValue == scope, reqId == nil || reqId == review.reqId else { break }
            if !unchanged { review.files = files }
            review.dir = dir
            if let rev { review.rev = rev }
            review.phase = .loaded
            reviews[tabId] = review

        case .subagentLoaded(let tabId, let subagent, let reqId):
            guard let reqId, session(for: tabId).subagentLoads[subagent.id]?.reqId == reqId else { break }
            sessions.mutate(tabId) { $0.subagentLoads[subagent.id]?.loaded = subagent }

        case .filesFound(let project, let query, let paths, let reqId):
            for place in FileSearchPlace.allCases { fileSearches[place]?.take(project: project, query: query, paths: paths, reqId: reqId) }

        case .sessionHistory(let tabId, let items, let context, let rows, let older, let forkedFrom):
            sessions.mutate(tabId) { s in
                s.forgetWork()
                s.take(history: items, older: older)
                s.rows = rows
                s.context = context
                s.forkedFrom = forkedFrom
                s.history = .loaded
                s.historyError = nil
                s.olderRequest = nil
            }
            resumes.removeValue(forKey: tabId)
            settleRewinds(tabId: tabId, with: items)
            reconcileSends(tabId: tabId, arrivedClientIds: Self.userClientIds(in: items).union(session(for: tabId).queued.compactMap(\.clientId)), historyComplete: true)
            awaitedQuestions = awaitedQuestions.filter { $0.value != tabId }
            pruneQuestionDrafts()
            requestOlder(tabId)

        case .sessionOlder(let tabId, let before, let older, let items):
            guard sessions[tabId]?.olderRequest?.before == before else { break }
            sessions.mutate(tabId) { s in
                s.prepend(items)
                s.older = older
                s.olderRequest = nil
            }
            requestOlder(tabId)

        // Until a new connection sends a thread's history, its core lays out only what is new. Those rows would hide the
        // items the phone holds, so the rows from before stay, and the history brings the rest.
        case .sessionRows(let tabId, _) where session(for: tabId).history == .stale,
             .sessionRowsPatch(let tabId, _, _) where session(for: tabId).history == .stale:
            break

        case .sessionRows(let tabId, let rows):
            sessions.mutate(tabId) { $0.rows = rows }

        case .sessionRowsPatch(let tabId, let from, let rows):
            sessions.mutate(tabId) { $0.patchRows(from: from, with: rows) }

        case .sessionEvent(let tabId, let event):
            applyThreadEvent(tabId: tabId, event: event)

        case .sessionUnsent(let tabId, let text, let images, let newWorktree, let clientId):
            if let clientId, outboundSends.settleUnsent(clientId) { break }
            restoreUnsent(tabId: tabId, text: text, images: images, newWorktree: newWorktree)

        case .worktreeWaitEnded(let tabId, let again):
            newWorktrees.waitEnded(tabId, again: again && !isStarted(tabId))

        case .worktreeLosses(let tabId, let losses, let reqId):
            takeWorktreeLosses(losses, tabId: tabId, reqId: reqId)

        case .worktreeRemoved(let tabId):
            worktreeRemoved(tabId: tabId)

        case .terminalScreen(let answer):
            takeTerminal(answer)

        case .queue(let tabId, let messages, let held):
            sessions.mutate(tabId) { s in
                s.queued = messages
                s.queueHeld = held
            }
            reconcileSends(tabId: tabId, arrivedClientIds: Set(messages.compactMap(\.clientId)), historyComplete: false)

        case .tabTitle(let tabId, let title):
            if let idx = tabs.firstIndex(where: { $0.id == tabId }) {
                tabs[idx].title = title
            }

        case .tabMoved(let tabId, let project):
            if let idx = tabs.firstIndex(where: { $0.id == tabId }) {
                tabs[idx].project = project
                newWorktrees.moved(tabId)
                tabBranches.removeValue(forKey: tabId)
                let watched = watchedScope(tabId: tabId)
                reviews.removeValue(forKey: tabId)
                if let watched { requestReview(tabId: tabId, scope: watched) }
                requestSpaceIfNeeded(project)
                requestProjectPluginsIfNeeded(project)
            }

        case .tabReopened(let tab, let index):
            if !tabs.contains(where: { $0.id == tab.id }) {
                let target = min(max(index, 0), tabs.count)
                tabs.insert(tab, at: target)
                if !demoMode { saveTabs() }
                requestSpaceIfNeeded(tab.project)
                requestLayoutIfNeeded(tab.id)
                requestProjectPluginsIfNeeded(tab.project)
            }
            lastOpened = OpenedTab(tabId: tab.id)

        case .tabMode(let tabId, let mode):
            if let idx = tabs.firstIndex(where: { $0.id == tabId }) {
                tabs[idx].permissionMode = mode
            }

        case .threadBranch(let tabId, let branch):
            if let branch {
                tabBranches[tabId] = branch
                // A turn of the open thread switched the branch, so the Space the phone holds is out of date.
                if tabId == viewedTabId, let project = tabs.first(where: { $0.id == tabId })?.project, let space = spaces[project], space.branch != branch {
                    readSpace(project)
                }
            } else {
                tabBranches.removeValue(forKey: tabId)
            }

        case .fsEntries(let path, let parent, let home, let entries, let error, _):
            fsLoading = false
            fsPath = path.isEmpty ? home : path
            fsParent = parent
            fsEntries = entries
            fsError = error

        case .fileFound(let file, let reqId):
            guard let reqId, let index = files.firstIndex(where: { $0.reqId == reqId }) else { break }
            files[index].file = file
            let read = files[index]
            sendOutbound { try OutboundMessage.fileRead(project: read.project, path: file, stamp: read.stamp, reqId: reqId) }

        case .file(let view, let reqId):
            answerFile(reqId) { read in
                if let content = view.content { read.phase = .loaded(content, stamp: view.stamp) }
            }

        case .asset(let key, let mediaType, let data, let missing, _):
            sendAssetRequests(assets.receive(key: key, mediaType: mediaType, data: data, missing: missing))

        case .error(let message, let detail, let reqId):
            if let reqId, FileSearchPlace.allCases.contains(where: { fileSearches[$0]?.fail(reqId: reqId) == true }) { break }
            if let reqId, failIconSearch(reqId: reqId, message: message) { break }
            if let reqId, settleList(reqId: reqId, message: message, detail: detail) { break }
            if let reqId { endWorktreeRemoval(reqId: reqId) }
            if let reqId { branchNotices.endCheck(reqId: reqId) }
            if let reqId, failTerminal(reqId: reqId, message: message) { break }
            // The core holds no such part of the thread any more, so the phone stops asking and keeps what it has.
            if let reqId, let tabId = sessions.id(where: { $0.olderRequest?.reqId == reqId }) {
                sessions.mutate(tabId) { s in
                    s.olderRequest = nil
                    s.older = nil
                }
            }
            if let reqId, let tabId = sessions.id(where: { $0.subagentLoads.values.contains { $0.reqId == reqId } }) {
                sessions.mutate(tabId) { s in
                    for (id, load) in s.subagentLoads where load.reqId == reqId { s.subagentLoads[id]?.error = message }
                }
                break
            }
            if answerFile(reqId, { $0.phase = .failed(message) }) { break }
            if let reqId, reqId == folderRequest?.reqId {
                fsLoading = false
                fsError = message
                break
            }
            if let reqId, let tabId = reviews.first(where: { $0.value.reqId == reqId })?.key {
                reviews[tabId]?.phase = .failed(message)
                break
            }
            if let reqId, let project = pastThreadRequests.first(where: { $0.value == reqId })?.key {
                pastThreadLists[project]?.phase = .failed(message)
                pastThreadRequests.removeValue(forKey: project)
                break
            }
            if let reqId, let tabId = resumes.first(where: { $0.value.reqId == reqId })?.key {
                sessions.mutate(tabId) { $0.historyError = message }
                break
            }
            if reqId == nil { failSettingsChanges(message: message, detail: detail) }
            report(message, detail: detail)

        case .done(let reqId):
            _ = settleList(reqId: reqId)

        case .mcpServers(let servers, let problem):
            takeMcpServers(servers, problem: problem)

        case .skills(let skills, let problem):
            take(\.skillLibrary, skills, problem: problem)

        case .plugins(let list, let problem):
            take(\.pluginLibrary, list, problem: problem)
            // The core sends this list after a plugin is turned on or off, which changes the setups too.
            requestSetups()

        case .mcpServerSaved(let error, let reqId):
            mcpServerSaved(error: error, reqId: reqId)

        case .notice(let message):
            notice = StoreNotice(id: UUID(), kind: .success, message: message)

        default:
            break
        }
    }

    private func applyThreadEvent(tabId: String, event: ThreadEvent) {
        let viewed = viewedTabId == tabId
        sessions.mutate(tabId) { s in
            switch event {
            case .item(let item):
                if case .result = item { s.stoppingState = nil }
                s.retry = nil
                if let idx = s.items.firstIndex(where: { $0.id == item.id }) {
                    s.items[idx] = item
                } else {
                    s.items.append(item)
                }
                if !viewed {
                    s.unread = true
                }

            case .textDelta(let id, let delta):
                s.retry = nil
                if let idx = s.items.firstIndex(where: { $0.id == id }),
                   case .text(let itemId, let prev, let done, let at, let interrupted) = s.items[idx]
                {
                    s.items[idx] = .text(id: itemId, text: prev + delta, done: done, at: at, interrupted: interrupted)
                } else {
                    s.items.append(.text(id: id, text: delta, done: false, at: nil, interrupted: nil))
                }

            case .thoughtDelta(let id, let delta, let label):
                s.retry = nil
                if let idx = s.items.firstIndex(where: { $0.id == id }),
                   case .thinking(let itemId, let prev, let kind, let oldLabel) = s.items[idx]
                {
                    s.items[idx] = .thinking(id: itemId, text: (prev ?? "") + delta, kind: kind, label: label ?? oldLabel)
                } else {
                    s.items.append(.thinking(id: id, text: delta, kind: "thought", label: label ?? "Thinking"))
                }

            case .itemsRemove(let ids):
                let set = Set(ids)
                s.items.removeAll { set.contains($0.id) }

            case .status(let busy, let canStop):
                s.busy = busy
                s.coreCanStop = canStop
                s.retry = nil
                if !busy { s.stoppingState = nil }

            case .stopping(let since, let unresponsive):
                let forcing = s.stoppingState?.forcing == true
                s.stoppingState = StoppingState(since: since, unresponsive: unresponsive, forcing: forcing)

            case .retry(let attempt, let maxRetries, let delayMs, let error):
                s.retry = RetryNotice(attempt: attempt, maxRetries: maxRetries, delayMs: delayMs, error: error)

            case .context(let reading):
                s.context = reading

            case .subagent, .subagentMeta, .subagentItems, .subagentItemsRemove, .subagentsDrop, .subagentsEarlier, .background:
                s.apply(subagentEvent: event)

            case .started, .unknown:
                break
            }
        }
        switch event {
        case .item(let item):
            if case .user(_, _, _, _, _, _, let clientId) = item, let clientId {
                reconcileSends(tabId: tabId, arrivedClientIds: [clientId], historyComplete: false)
            }
            // The turn may have written an image that was missing before.
            if case .result = item { sendAssetRequests(assets.retryMissing(force: true)) }
            if case .question(_, let requestId, _, _) = item { awaitedQuestions.removeValue(forKey: requestId) }
            pruneQuestionDrafts()
        case .itemsRemove:
            pruneQuestionDrafts()
        default:
            break
        }
    }

    // MARK: - Helpers

    private func ensureConnection() -> RemoteConnection {
        if let transport { return transport }
        let id = UUID()
        let conn = RemoteConnection(credentials: credentials) { [weak self] event in
            Task { @MainActor [weak self] in
                guard let self, transportId == id else { return }
                handleConnectionEvent(event)
            }
        }
        transport = conn
        transportId = id
        return conn
    }

    private func connectAuth(mac: PairedMac) {
        let conn = ensureConnection()
        Task { await conn.connect(mode: .auth(mac)) }
    }

    func handleConnectionEvent(_ event: ConnectionEvent) {
        guard !demoMode else { return }
        switch event {
        case .connecting, .connected, .reconnecting, .disconnected:
            clearSettingsLists()
            loseCommandChanges()
            worktreeRemovals = [:]
            branchNotices.checking = [:]
            shownTerminal?.reqId = nil
        case .pairingPending, .message, .unreadable: break
        }
        switch event {
        case .connecting(let host):
            if case .connectingToMac = connectionState {
                break
            } else if let mac = connectionState.pairedMac {
                connectionState = .reconnecting(mac, reason: "Connecting to \(mac.hostname)…")
            } else {
                connectionState = .connecting(host: host)
            }
            // A dead socket the app itself replaces reports no drop, only this.
            restorePendingSends()

        case .pairingPending(let confirmCode, let hostname, _):
            connectionState = .pairingPending(confirmCode: confirmCode, hostname: hostname)

        case .connected(let mac, let version, let home, let features, let newlyPaired):
            coreVersion = version
            macHome = home ?? ""
            coreFeatures = features
            fetchedSpaces.removeAll()
            fetchedLayouts.removeAll()
            fetchedProjectPlugins.removeAll()
            fetchedSetups = false
            lastPluginVisible = nil
            let failedResumes = Set(resumes.keys.filter { sessions[$0]?.historyError != nil })
            // The core sends a thread's state to each connection afresh, and what it no longer holds it does not send.
            for id in sessions.ids {
                for question in openQuestions(tabId: id) where questionDrafts[question] != nil { awaitedQuestions[question] = id }
                sessions.mutate(id) { $0.forgetConnection(keepRequests: id == viewedTabId) }
            }
            tabBranches = [:]
            newWorktrees.forgetMaking()
            // A resume the core bound only loads on the new connection, since a second resume would end a turn that
            // started meanwhile. One that failed resumes again on Retry. A tab whose resume the core may not have had
            // keeps its thread, so the list does not offer it twice.
            resumes = resumes.filter { !$0.value.bound || failedResumes.contains($0.key) }
            tabSessions = tabSessions.filter { resumes[$0.key] != nil }
            for id in resumes.keys { resumes[id]?.reqId = nil }
            for index in askedRewinds.indices { askedRewinds[index].unanswered = true }
            // A list or a file search the old connection did not answer is asked for again.
            let unanswered = pastThreadRequests.keys
            pastThreadRequests = [:]
            reloadViewedOnTabs = true
            reloadWatchedReviewsOnTabs = true
            connectionState = .connected(mac)
            sendAssetRequests(assets.resetPending())
            for project in unanswered { loadPastThreads(project: project) }
            for place in FileSearchPlace.allCases {
                if let search = fileSearches[place]?.askAgain() { sendFileSearch(search) }
            }
            pairingLeftMac = false
            if newlyPaired { pushKeys.delete() }
            registerPush()
        case .message(let msg):
            handleIncoming(msg)

        case .unreadable(let frame):
            if case .tooLarge = frame.reason { report("A message from the Mac was too large to load.") }
            // Only an item larger than a page makes one too large, so the thread goes on without that item.
            if frame.type == "session.older", let tabId = frame.tabId, let before = frame.before {
                handleIncoming(.sessionOlder(tabId: tabId, before: before, older: frame.older, items: []))
            }
            if frame.isHistory, let tabId = frame.tabId {
                let reason = if case .tooLarge = frame.reason {
                    "This thread is too large to load on this device."
                } else {
                    "Comet could not read this thread from your Mac."
                }
                sessions.mutate(tabId) { $0.historyError = reason }
            }

        case .reconnecting(let reason):
            if case .connectingToMac = connectionState {
                break
            } else if let mac = credentials.loadPairedMac() ?? connectionState.pairedMac {
                connectionState = .reconnecting(mac, reason: reason)
            }
            restorePendingSends()

        case .disconnected(let reason, let revoked):
            if isPairing {
                connectionState = .pairingFailed(reason: reason)
            } else if revoked {
                let macName = connectionState.pairedMac?.hostname ?? credentials.loadPairedMac()?.hostname
                credentials.savePairedMac(nil)
                connectionState = .revoked(macName: macName, reason: reason)
                if macName == nil { report(reason) }
            } else if let mac = credentials.loadPairedMac() ?? connectionState.pairedMac {
                connectionState = .disconnected(mac, reason: reason)
            } else {
                report(reason)
                connectionState = .unpaired
            }
            restorePendingSends()
        }
    }

    private var isPairing: Bool {
        switch connectionState {
        case .connecting, .pairingPending: true
        default: false
        }
    }

    private func saveTabs() {
        let snapshot = tabs, active = coreActiveTabId
        sendOutbound { try OutboundMessage.tabsSave(tabs: snapshot, active: active) }
    }

    // A core without `thread.load` sends a thread's history only when its tab comes to the front, on every client.
    private func requestHistory(_ tabId: String) {
        if let resume = resumes[tabId] {
            if resume.reqId == nil { sendResume(tabId) }
        } else if let load = historyLoad(tabId) {
            sendOutbound(load)
        } else if coreActiveTabId != tabId {
            coreActiveTabId = tabId
            saveTabs()
        }
    }

    private func historyLoad(_ tabId: String) -> (() throws -> String)? {
        if coreFeatures.contains(CometProtocol.threadPages) {
            return { try OutboundMessage.threadLoad(tabId: tabId, turns: Self.firstPageTurns) }
        }
        if coreFeatures.contains(CometProtocol.threadLoad) {
            return { try OutboundMessage.threadLoad(tabId: tabId) }
        }
        return nil
    }

    // The core reads the thread on the resume, and the load waits for that read. Every core sends a resumed thread
    // whole to a client that cannot load it, so a core without `thread.load` needs only the resume.
    private func sendResume(_ tabId: String, saving: Bool = false) {
        guard connectionState.isConnected, let resume = resumes[tabId] else { return }
        let reqId = "resume-\(UUID().uuidString.prefix(8))"
        resumes[tabId]?.reqId = reqId
        let snapshot = tabs, active = coreActiveTabId
        let save: (() throws -> String)? = saving ? { try OutboundMessage.tabsSave(tabs: snapshot, active: active) } : nil
        let builders = [save, { try OutboundMessage.threadResume(tabId: tabId, agent: resume.agent, threadId: resume.threadId, reqId: reqId) }, historyLoad(tabId)]
        sendOutbound(builders.compactMap { $0 })
    }

    // Only the thread on screen asks for its older items, one page at a time, until it is whole.
    private func requestOlder(_ tabId: String) {
        guard !demoMode, viewedTabId == tabId, let s = sessions[tabId], s.history == .loaded, s.olderRequest == nil, let before = s.older else { return }
        let request = TabSessionState.OlderRequest(before: before, reqId: UUID().uuidString)
        sessions.mutate(tabId) { $0.olderRequest = request }
        sendOutbound { try OutboundMessage.threadOlder(tabId: tabId, before: request.before, reqId: request.reqId) }
    }

    private func requestSpaceIfNeeded(_ project: String) {
        guard fetchedSpaces.insert(project).inserted else { return }
        readSpace(project)
        requestModels(project: project)
    }

    // For what shows a project's branch, since the core sends a new Space by itself only for the project in the Mac's front tab.
    private func refreshSpace(_ project: String) {
        guard !demoMode else { return }
        if fetchedSpaces.contains(project) { readSpace(project) } else { requestSpaceIfNeeded(project) }
    }

    private func readSpace(_ project: String) {
        sendOutbound { try OutboundMessage.projectGet(project: project, part: "space") }
    }

    private func requestLayoutIfNeeded(_ tabId: String) {
        guard fetchedLayouts.insert(tabId).inserted else { return }
        sendOutbound { try OutboundMessage.layoutGet(tabId: tabId) }
    }

    private func requestProjectPluginsIfNeeded(_ project: String) {
        guard fetchedProjectPlugins.insert(project).inserted else { return }
        sendOutbound { try OutboundMessage.projectGet(project: project, part: "plugins") }
    }

    // The core answers with the setups of every project that has plugins. The project it is asked for only comes first.
    private func requestSetups() {
        let front = tabs.first { $0.id == coreActiveTabId } ?? tabs.first
        guard !demoMode, let project = front?.project ?? recentProjects.first else { return }
        fetchedSetups = sendOutbound { try OutboundMessage.setupsGet(project: project) }
    }

    // Messages built together go out in one task, so they reach the core in order.
    @discardableResult
    func sendOutbound(_ builders: (() throws -> String)...) -> Bool {
        sendOutbound(builders)
    }

    @discardableResult
    private func sendOutbound(_ builders: [() throws -> String]) -> Bool {
        guard connectionState.isConnected else { return false }
        do {
            let texts = try builders.map { try $0() }
            if sentForTesting != nil {
                sentForTesting?.append(contentsOf: texts)
                return true
            } else if let transport {
                Task {
                    for text in texts { await transport.send(text) }
                }
                return true
            }
            return false
        } catch {
            report(error.localizedDescription)
            return false
        }
    }

    // True once the socket took them. One that died unnoticed still reads as connected.
    func sendBytes(_ bytes: Data) async -> Bool {
        guard connectionState.isConnected else { return false }
        if sentBytesForTesting != nil {
            await holdBytesForTesting?()
            defer { failNextSendForTesting = false }
            if !failNextSendForTesting { sentBytesForTesting?.append(bytes) }
            return !failNextSendForTesting
        }
        return await transport?.send(bytes) ?? false
    }

    private func resetRuntimeState() {
        tabs = []
        coreActiveTabId = nil
        coreFeatures = []
        reloadViewedOnTabs = false
        recentProjects = []
        agents = []
        spaces = [:]
        tabBranches = [:]
        branchNotices = BranchNotices()
        worktreeRemovals = [:]
        shownTerminal = nil
        sessions.replace(with: [:])
        finder.close()
        restoreDrafts()
        projectSkills = [:]
        projectModels = [:]
        projectCommands = [:]
        commandDraft = nil
        iconSearches = [:]
        clearSettingsLists()
        reviews = [:]
        diffComments = [:]
        files = []
        watchedReviews = [:]
        reviewScopes = [:]
        reloadWatchedReviewsOnTabs = false
        questionDrafts = [:]
        awaitedQuestions = [:]
        outboundSends.clear()
        fileSearches = Self.noFileSearches
        demoFiles = [:]
        demoFolders = [:]
        demoLocked = []
        demoReviews = [:]
        demoReview = .changes
        demoPastThreads = [:]
        demoPastThreadsAnswer = .listed
        pastThreadLists = [:]
        pastThreadRequests = [:]
        tabSessions = [:]
        askedRewinds = []
        resumes = [:]
        fetchedSpaces = []
        plugins.clear()
        assets.clear()
        fetchedLayouts = []
        fetchedProjectPlugins = []
        fetchedSetups = false
        lastPluginVisible = nil
        viewedTabId = nil
        lastOpened = nil
        push.tabToOpen = nil
    }
}
