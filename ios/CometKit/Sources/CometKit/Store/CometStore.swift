import Foundation
import Observation

public enum ConnectionState: Sendable, Equatable {
    case unpaired
    case connecting(host: String)
    case pairingPending(confirmCode: String, hostname: String)
    case connected(PairedMac)
    case reconnecting(PairedMac, reason: String)
    case disconnected(PairedMac, reason: String)
    case revoked(reason: String)

    public var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }

    public var pairedMac: PairedMac? {
        switch self {
        case .connected(let mac), .reconnecting(let mac, _), .disconnected(let mac, _):
            return mac
        default:
            return nil
        }
    }
}

public enum TabFilterMode: String, Sendable, CaseIterable {
    case all
    case needsApproval
    case working

    public var next: TabFilterMode {
        switch self {
        case .all: return .needsApproval
        case .needsApproval: return .working
        case .working: return .all
        }
    }

    public var label: String {
        switch self {
        case .all: return "All"
        case .needsApproval: return "Needs approval"
        case .working: return "Working"
        }
    }
}

public struct TabSessionState: Sendable, Equatable {
    public var items: [ThreadItem] = []
    public var busy: Bool = false
    public var stopping: Bool = false
    public var context: ContextReading?
    public var queued: [QueuedMessage] = []
    public var queueHeld: Bool = false
    public var unread: Bool = false
    public var hydrated: Bool = false

    public init() {}

    public var pendingPermission: (id: String, requestId: String, tool: String, detail: String, reason: String?, allowSession: Bool)? {
        for item in items.reversed() {
            if case .permission(let id, let reqId, let tool, _, let detail, let reason, let allowSession, let answered) = item,
               answered != true
            {
                return (id, reqId, tool, detail, reason, allowSession)
            }
        }
        return nil
    }

    public var pendingQuestion: (id: String, requestId: String, questions: [Question])? {
        for item in items.reversed() {
            if case .question(let id, let reqId, let questions, let answered) = item,
               answered != true
            {
                return (id, reqId, questions)
            }
        }
        return nil
    }

    public var needsAttention: Bool {
        pendingPermission != nil || pendingQuestion != nil
    }
}

@MainActor
@Observable
public final class CometStore {
    public var connectionState: ConnectionState = .unpaired
    public var coreVersion: String?
    public var macHome: String = ""

    public var tabs: [TabInfo] = []
    public var activeTabId: String?
    public var recentProjects: [String] = []
    public var agents: [AgentInfo] = []
    public var settings: CometSettings?
    public var spaces: [String: Space] = [:]
    public var tabBranches: [String: String] = [:]
    public var sessions: [String: TabSessionState] = [:]

    public var fsEntries: [FsEntry] = []
    public var fsPath: String = ""
    public var fsParent: String?
    public var fsLoading: Bool = false

    public var searchQuery: String = ""
    public var filterMode: TabFilterMode = .all
    public var lastError: String?
    public var demoMode: Bool = false
    public var isLocalDevMode: Bool = false

    public let credentials: CredentialStoring
    private var transport: RemoteConnection?
    private var viewedTabId: String?
    private var fetchedSpaces = Set<String>()

    public init(credentials: CredentialStoring = KeychainCredentialStore()) {
        self.credentials = credentials
        if let mac = credentials.loadPairedMac() {
            connectionState = .disconnected(mac, reason: "Connecting…")
        }
    }

    // MARK: - Connection Lifecycle

    public func startIfPaired() {
        guard !demoMode, let mac = credentials.loadPairedMac() else { return }
        isLocalDevMode = false
        connectAuth(mac: mac)
    }

    public func startForDevIfAvailable() {
        if let envSock = ProcessInfo.processInfo.environment["COMET_SOCKET"], !envSock.isEmpty {
            connectLocalCore(socketPath: envSock)
            return
        }
        if credentials.loadPairedMac() == nil, let sock = RemoteConnection.discoverLocalCoreSocket() {
            connectLocalCore(socketPath: sock)
            return
        }
        startIfPaired()
    }

    public func connectLocalCore(socketPath: String? = nil) {
        guard let resolved = socketPath ?? RemoteConnection.discoverLocalCoreSocket() else {
            lastError = "No local Comet core socket found. Start Comet or run `mise run dev`."
            return
        }
        demoMode = false
        isLocalDevMode = true
        lastError = nil
        resetRuntimeState()
        let conn = ensureConnection()
        Task { await conn.connect(mode: .localUnix(path: resolved)) }
    }

    public func handleForeground() {
        guard !demoMode else { return }
        if case .reconnecting = connectionState {
            Task { await transport?.reconnectNow() }
        } else if case .disconnected(let mac, _) = connectionState {
            if isLocalDevMode, let path = mac.host {
                connectLocalCore(socketPath: path)
            } else {
                connectAuth(mac: mac)
            }
        }
    }

    public func reconnect() {
        guard !demoMode else { return }
        if transport != nil {
            Task { await transport?.reconnectNow() }
        } else if let mac = credentials.loadPairedMac() {
            connectAuth(mac: mac)
        }
    }

    public func pair(uri rawURI: String, deviceName: String) {
        lastError = nil
        do {
            let parsed = try DeviceCrypto.parsePairingURI(rawURI)
            demoMode = false
            isLocalDevMode = false
            resetRuntimeState()
            let conn = ensureConnection()
            Task {
                await conn.connect(mode: .pair(
                    host: parsed.host,
                    ip: parsed.ip,
                    port: parsed.port,
                    pairingCode: parsed.code,
                    deviceName: deviceName
                ))
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func pairManual(host: String, port: Int, code: String, deviceName: String) {
        let trimmed = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            lastError = "Enter your Mac's Tailscale name or IP."
            return
        }
        guard !DeviceCrypto.normalizePairingCode(code).isEmpty else {
            lastError = "Enter the pairing code shown in Comet on your Mac."
            return
        }
        demoMode = false
        isLocalDevMode = false
        lastError = nil
        resetRuntimeState()
        let isIP = trimmed.allSatisfy { $0.isNumber || $0 == "." || $0 == ":" }
        let conn = ensureConnection()
        Task {
            await conn.connect(mode: .pair(
                host: isIP ? nil : trimmed,
                ip: isIP ? trimmed : nil,
                port: port,
                pairingCode: code,
                deviceName: deviceName
            ))
        }
    }

    public func cancelPairing() {
        Task { await transport?.disconnect() }
        if let mac = credentials.loadPairedMac() {
            connectionState = .disconnected(mac, reason: "Disconnected")
        } else {
            connectionState = .unpaired
        }
    }

    public func unpair() {
        demoMode = false
        isLocalDevMode = false
        Task { await transport?.disconnect() }
        credentials.savePairedMac(nil)
        _ = try? credentials.resetKeypair()
        resetRuntimeState()
        connectionState = .unpaired
    }

    public func disconnectLocalCore() {
        demoMode = false
        isLocalDevMode = false
        Task { await transport?.disconnect() }
        resetRuntimeState()
        if let mac = credentials.loadPairedMac() {
            connectionState = .disconnected(mac, reason: "Disconnected")
        } else {
            connectionState = .unpaired
        }
    }

    // MARK: - Tabs & Threads

    public var filteredTabs: [TabInfo] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return tabs.filter { tab in
            let sess = sessions[tab.id]
            switch filterMode {
            case .all: break
            case .needsApproval:
                if sess?.needsAttention != true { return false }
            case .working:
                if sess?.busy != true { return false }
            }
            if !q.isEmpty {
                let branch = branchFor(tab: tab) ?? ""
                let match = tab.title.localizedCaseInsensitiveContains(q) ||
                    tab.projectName.localizedCaseInsensitiveContains(q) ||
                    branch.localizedCaseInsensitiveContains(q)
                if !match { return false }
            }
            return true
        }
    }

    public var groupedProjectPaths: [String] {
        var seen = Set<String>()
        var result: [String] = []
        for tab in filteredTabs {
            if seen.insert(tab.project).inserted {
                result.append(tab.project)
            }
        }
        return result
    }

    public func tabs(inProject project: String) -> [TabInfo] {
        filteredTabs.filter { $0.project == project }
    }

    public func session(for tabId: String) -> TabSessionState {
        sessions[tabId] ?? TabSessionState()
    }

    public func branchFor(tab: TabInfo) -> String? {
        tabBranches[tab.id] ?? spaces[tab.project]?.branch
    }

    public func hasOtherAttention(excluding tabId: String) -> Bool {
        tabs.contains { $0.id != tabId && (sessions[$0.id]?.needsAttention == true || sessions[$0.id]?.unread == true) }
    }

    public func openTab(_ tabId: String) {
        viewedTabId = tabId
        var s = sessions[tabId] ?? TabSessionState()
        s.unread = false
        sessions[tabId] = s
        if activeTabId != tabId {
            activeTabId = tabId
            if !demoMode && !s.hydrated {
                sendTabsSave(active: tabId)
            }
        }
        if let tab = tabs.first(where: { $0.id == tabId }), !demoMode {
            requestSpaceIfNeeded(tab.project)
        }
    }

    public func leaveTab() {
        viewedTabId = nil
    }

    public func createTab(project: String, agent: AgentId) -> String {
        let newId = UUID().uuidString.lowercased()
        let defaults = settings?.agents[agent.rawValue]
        let tab = TabInfo(
            id: newId,
            title: "New thread",
            project: project,
            agent: agent,
            model: defaults?.model ?? "default",
            effort: defaults?.effort,
            permissionMode: defaults?.permissionMode ?? .auto
        )
        tabs.append(tab)
        activeTabId = newId
        var s = TabSessionState()
        s.hydrated = true
        sessions[newId] = s
        if !demoMode {
            sendTabsSave(active: newId)
            requestSpaceIfNeeded(project)
        }
        return newId
    }

    public func closeTab(_ tabId: String) {
        tabs.removeAll { $0.id == tabId }
        sessions.removeValue(forKey: tabId)
        tabBranches.removeValue(forKey: tabId)
        if activeTabId == tabId {
            activeTabId = tabs.first?.id
        }
        if !demoMode {
            sendTabsSave(active: activeTabId)
        }
    }

    public func sendMessage(tabId: String, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        if demoMode {
            var s = sessions[tabId] ?? TabSessionState()
            s.items.append(.user(id: UUID().uuidString, text: trimmed, at: Date().timeIntervalSince1970 * 1000, steered: nil, waiting: nil))
            s.busy = true
            sessions[tabId] = s
            Task {
                try? await Task.sleep(for: .milliseconds(450))
                var after = self.sessions[tabId] ?? TabSessionState()
                after.busy = false
                after.items.append(.text(
                    id: UUID().uuidString,
                    text: "Updated preview response for **\(trimmed)** in demo mode. Pair with your Mac over Tailscale to run real Claude, Codex, or Antigravity sessions.",
                    done: true,
                    at: Date().timeIntervalSince1970 * 1000,
                    interrupted: nil
                ))
                self.sessions[tabId] = after
            }
            return
        }

        let isBusy = sessions[tabId]?.busy == true
        let followUp: FollowUp? = isBusy ? (settings?.threads.followUp ?? .steer) : nil
        sendOutbound { try OutboundMessage.sessionSend(tabId: tabId, text: trimmed, followUp: followUp) }
    }

    public func interrupt(tabId: String) {
        if demoMode {
            sessions[tabId]?.busy = false
            return
        }
        sendOutbound { try OutboundMessage.sessionInterrupt(tabId: tabId) }
    }

    public func forceStop(tabId: String) {
        if demoMode {
            sessions[tabId]?.busy = false
            return
        }
        sendOutbound { try OutboundMessage.sessionForceStop(tabId: tabId) }
    }

    public func clearThread(tabId: String) {
        if demoMode {
            sessions[tabId]?.items = []
            sessions[tabId]?.busy = false
            return
        }
        sendOutbound { try OutboundMessage.threadClear(tabId: tabId) }
    }

    public func answerPermission(tabId: String, requestId: String, answer: PermissionAnswer) {
        if var s = sessions[tabId] {
            for idx in s.items.indices {
                if case .permission(let id, let req, let tool, let kind, let detail, let reason, let allowSession, _) = s.items[idx],
                   req == requestId
                {
                    s.items[idx] = .permission(id: id, requestId: req, tool: tool, kind: kind, detail: detail, reason: reason, allowSession: allowSession, answered: true)
                }
            }
            sessions[tabId] = s
        }
        if demoMode {
            sessions[tabId]?.items.append(.tool(
                id: UUID().uuidString,
                name: "Bash",
                summary: "Ran approved command",
                file: nil,
                edits: nil,
                result: ToolResult(output: "120 pass, 0 fail (184ms)", isError: false, stopped: nil),
                kind: "command",
                label: answer == .decline ? "Declined command" : "Ran bun test · 120 pass"
            ))
            return
        }
        sendOutbound { try OutboundMessage.permissionAnswer(tabId: tabId, requestId: requestId, answer: answer) }
    }

    public func answerQuestion(tabId: String, requestId: String, answers: [String: String]?) {
        if var s = sessions[tabId] {
            for idx in s.items.indices {
                if case .question(let id, let req, let questions, _) = s.items[idx], req == requestId {
                    s.items[idx] = .question(id: id, requestId: req, questions: questions, answered: true)
                }
            }
            sessions[tabId] = s
        }
        if !demoMode {
            sendOutbound { try OutboundMessage.questionAnswer(tabId: tabId, requestId: requestId, answers: answers) }
        }
    }

    public func updateTabSettings(tabId: String, agent: AgentId? = nil, model: String? = nil, permissionMode: PermissionMode? = nil) {
        guard let idx = tabs.firstIndex(where: { $0.id == tabId }) else { return }
        if let agent { tabs[idx].agent = agent }
        if let model { tabs[idx].model = model }
        if let permissionMode { tabs[idx].permissionMode = permissionMode }
        if !demoMode {
            sendTabsSave(active: activeTabId)
        }
    }

    public func sendQueued(tabId: String, id: String) {
        if !demoMode { sendOutbound { try OutboundMessage.queueSend(tabId: tabId, id: id) } }
    }

    public func removeQueued(tabId: String, id: String) {
        if !demoMode { sendOutbound { try OutboundMessage.queueRemove(tabId: tabId, id: id) } }
    }

    public func resumeQueue(tabId: String) {
        if !demoMode { sendOutbound { try OutboundMessage.queueResume(tabId: tabId) } }
    }

    public func browseFolder(path: String? = nil) {
        guard !demoMode else { return }
        fsLoading = true
        sendOutbound { try OutboundMessage.fsList(path: path, reqId: "fs-\(UUID().uuidString.prefix(8))") }
    }

    // MARK: - Demo Mode

    public func enableDemoMode() {
        demoMode = true
        resetRuntimeState()
        let demoMac = PairedMac(
            deviceId: "demo-mac",
            deviceName: "iPhone",
            hostname: "MacBook Pro (Demo)",
            host: "macbook-pro.tail.ts.net",
            ip: nil,
            port: 7420,
            serverId: "demo"
        )
        connectionState = .connected(demoMac)
        recentProjects = ["/Users/me/scmmishra/desk", "/Users/me/scmmishra/comet-ios"]
        tabs = [
            TabInfo(id: "t1", title: "Fix bridge reconcile", project: "/Users/me/scmmishra/desk", agent: .claude, model: "claude-sonnet-4-6", permissionMode: .auto),
            TabInfo(id: "t2", title: "Verify QR BCH format", project: "/Users/me/scmmishra/desk", agent: .antigravity, model: "default", permissionMode: .auto),
            TabInfo(id: "t3", title: "NWProtocolWebSocket", project: "/Users/me/scmmishra/comet-ios", agent: .codex, model: "gpt-5-codex", permissionMode: .default),
        ]
        activeTabId = "t1"
        spaces = [
            "/Users/me/scmmishra/desk": Space(name: "desk", root: "/Users/me/scmmishra/desk", branch: "main", upstream: SpaceUpstream(ahead: 2, behind: 0), changes: SpaceChanges(files: 3, additions: 115, deletions: 57), pr: SpacePR(number: 29, title: "Remote bridge refactor", url: "https://github.com", state: "OPEN", draft: false)),
            "/Users/me/scmmishra/comet-ios": Space(name: "comet-ios", root: "/Users/me/scmmishra/comet-ios", branch: "feat/ws", upstream: SpaceUpstream(ahead: 4, behind: 0), changes: SpaceChanges(files: 2, additions: 84, deletions: 11), pr: nil),
        ]
        var s1 = TabSessionState()
        s1.hydrated = true
        s1.context = ContextReading(percent: 34, tokens: 68_000, maxTokens: 200_000, model: "claude-sonnet-4-6")
        s1.items = [
            .user(id: "u1", text: "Unify enable/disable lifecycle in RemoteBridge into one reconcile() path and ensure failed disables surface cleanly.", at: nil, steered: nil, waiting: nil),
            .text(id: "a1", text: "**Bridge lifecycle unified under `reconcile()`.**\n\nInstead of two branching start and stop paths, `reconcile()` tracks one desired transport generation and tears down stale bindings cleanly:\n\n```ts\nasync reconcile(next: RemoteConfig) {\n  const gen = ++this.generation\n  if (!next.enabled) return this.teardown(gen)\n  await this.bindTailscale(next, gen)\n}\n```", done: true, at: nil, interrupted: nil),
            .tool(id: "tl1", name: "Edit", summary: "core/src/platform/remote/bridge.ts", file: "core/src/platform/remote/bridge.ts", edits: [TextEditItem(before: "if (wasEnabled && !cfg.enabled) await this.stopServer()", after: "return this.reconcile(nextConfig)")], result: nil, kind: "edit", label: "Edited core/src/platform/remote/bridge.ts"),
            .permission(id: "p1", requestId: "req-1", tool: "Bash", kind: "command", detail: "bun test core/src/platform/remote", reason: "Runs the remote bridge unit suite after unifying reconcile().", allowSession: true, answered: false),
        ]
        var s2 = TabSessionState()
        s2.hydrated = true
        s2.unread = true
        s2.items = [
            .user(id: "u2", text: "Check why QR format bit i=8 skipped the vertical timing coordinate.", at: nil, steered: nil, waiting: nil),
            .text(id: "a2", text: "**Fixed off-by-one coordinate jump at `i = 8`.**\n\n`writeFormat()` placed bit 8 over the horizontal timing strip instead of stepping past row 6. Dual-copy BCH verification passes across all error levels.", done: true, at: nil, interrupted: nil),
        ]
        var s3 = TabSessionState()
        s3.hydrated = true
        s3.busy = true
        s3.items = [
            .user(id: "u3", text: "Wire Ed25519 challenge signing over NWProtocolWebSocket with Tailscale MagicDNS.", at: nil, steered: nil, waiting: nil),
            .text(id: "a3", text: "**Streaming client handshake in `RemoteConnection.swift`.**\n\nUsing `CryptoKit.Curve25519.Signing` to sign the server challenge nonce over `NWProtocolWebSocket`.", done: false, at: nil, interrupted: nil),
        ]
        sessions = ["t1": s1, "t2": s2, "t3": s3]
    }

    public func exitDemoMode() {
        demoMode = false
        resetRuntimeState()
        if let mac = credentials.loadPairedMac() {
            connectionState = .disconnected(mac, reason: "Connecting…")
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

        case .recent(let projects):
            recentProjects = projects

        case .tabs(let nextTabs, let active):
            tabs = nextTabs
            activeTabId = active
            for tab in nextTabs {
                requestSpaceIfNeeded(tab.project)
            }

        case .agents(let list):
            agents = list

        case .agentPatch(let id, let state, let name, let problem, let models):
            guard let idx = agents.firstIndex(where: { $0.id == id }) else { break }
            if let state { agents[idx].state = state }
            if let name { agents[idx].name = name }
            agents[idx].problem = problem
            if let models { agents[idx].models = models }

        case .projectSpace(let project, let space):
            if let space {
                spaces[project] = space
            } else {
                spaces.removeValue(forKey: project)
            }

        case .sessionHistory(let tabId, let items, let context):
            var s = sessions[tabId] ?? TabSessionState()
            s.items = items
            s.context = context
            s.hydrated = true
            sessions[tabId] = s

        case .sessionEvent(let tabId, let event):
            applyThreadEvent(tabId: tabId, event: event)

        case .queue(let tabId, let messages, let held):
            var s = sessions[tabId] ?? TabSessionState()
            s.queued = messages
            s.queueHeld = held
            sessions[tabId] = s

        case .tabTitle(let tabId, let title):
            if let idx = tabs.firstIndex(where: { $0.id == tabId }) {
                tabs[idx].title = title
            }

        case .tabMode(let tabId, let mode):
            if let idx = tabs.firstIndex(where: { $0.id == tabId }) {
                tabs[idx].permissionMode = mode
            }

        case .threadBranch(let tabId, let branch):
            if let branch {
                tabBranches[tabId] = branch
            } else {
                tabBranches.removeValue(forKey: tabId)
            }

        case .fsEntries(let path, let parent, let home, let entries, let error, _):
            fsLoading = false
            fsPath = path.isEmpty ? home : path
            fsParent = parent
            fsEntries = entries
            if let error { lastError = error }

        case .error(let message, _, _):
            fsLoading = false
            lastError = message

        case .notice(let message):
            lastError = message

        default:
            break
        }
    }

    private func applyThreadEvent(tabId: String, event: ThreadEvent) {
        var s = sessions[tabId] ?? TabSessionState()
        switch event {
        case .item(let item):
            if let idx = s.items.firstIndex(where: { $0.id == item.id }) {
                s.items[idx] = item
            } else {
                s.items.append(item)
            }
            if viewedTabId != tabId {
                s.unread = true
            }

        case .textDelta(let id, let delta):
            if let idx = s.items.firstIndex(where: { $0.id == id }),
               case .text(let itemId, let prev, let done, let at, let interrupted) = s.items[idx]
            {
                s.items[idx] = .text(id: itemId, text: prev + delta, done: done, at: at, interrupted: interrupted)
            } else {
                s.items.append(.text(id: id, text: delta, done: false, at: nil, interrupted: nil))
            }

        case .thoughtDelta(let id, let delta, let label):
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

        case .status(let busy):
            s.busy = busy
            if !busy { s.stopping = false }

        case .stopping:
            s.stopping = true

        case .context(let reading):
            s.context = reading

        case .started, .retry, .unknown:
            break
        }
        sessions[tabId] = s
    }

    // MARK: - Helpers

    private func ensureConnection() -> RemoteConnection {
        if let transport { return transport }
        let conn = RemoteConnection(credentials: credentials) { [weak self] event in
            Task { @MainActor [weak self] in
                self?.handleConnectionEvent(event)
            }
        }
        transport = conn
        return conn
    }

    private func connectAuth(mac: PairedMac) {
        let conn = ensureConnection()
        Task { await conn.connect(mode: .auth(mac)) }
    }

    private func handleConnectionEvent(_ event: ConnectionEvent) {
        guard !demoMode else { return }
        switch event {
        case .connecting(let host):
            if let mac = connectionState.pairedMac {
                connectionState = .reconnecting(mac, reason: "Connecting to \(mac.hostname)…")
            } else {
                connectionState = .connecting(host: host)
            }

        case .pairingPending(let confirmCode, let hostname, _):
            connectionState = .pairingPending(confirmCode: confirmCode, hostname: hostname)

        case .connected(let mac, let version):
            coreVersion = version
            lastError = nil
            fetchedSpaces.removeAll()
            connectionState = .connected(mac)

        case .message(let msg):
            handleIncoming(msg)

        case .reconnecting(let reason):
            if let mac = credentials.loadPairedMac() ?? connectionState.pairedMac {
                connectionState = .reconnecting(mac, reason: reason)
            }

        case .disconnected(let reason, let revoked):
            if revoked {
                if !isLocalDevMode { credentials.savePairedMac(nil) }
                isLocalDevMode = false
                connectionState = .revoked(reason: reason)
            } else if isLocalDevMode {
                let mac = connectionState.pairedMac ?? PairedMac(deviceId: "local", deviceName: "Local Dev", hostname: "Local Mac", host: nil, ip: nil, port: 0, serverId: "local")
                connectionState = .disconnected(mac, reason: reason)
            } else if let mac = credentials.loadPairedMac() ?? connectionState.pairedMac {
                connectionState = .disconnected(mac, reason: reason)
            } else {
                lastError = reason
                connectionState = .unpaired
            }
        }
    }

    private func sendTabsSave(active: String?) {
        let snapshotTabs = tabs
        sendOutbound { try OutboundMessage.tabsSave(tabs: snapshotTabs, active: active) }
    }

    private func requestSpaceIfNeeded(_ project: String) {
        guard fetchedSpaces.insert(project).inserted else { return }
        sendOutbound { try OutboundMessage.projectGet(project: project, part: "space") }
    }

    private func sendOutbound(_ builder: () throws -> String) {
        guard let transport, connectionState.isConnected else { return }
        do {
            let text = try builder()
            Task { await transport.send(text) }
        } catch {
            lastError = error.localizedDescription
        }
    }

    private func resetRuntimeState() {
        tabs = []
        activeTabId = nil
        recentProjects = []
        agents = []
        spaces = [:]
        tabBranches = [:]
        sessions = [:]
        fetchedSpaces = []
        viewedTabId = nil
    }
}
