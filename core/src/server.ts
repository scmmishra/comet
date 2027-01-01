import { decodePtyFrame, encodePtyOutput, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, HISTORY_ON_REQUEST, PARTIAL_LAYOUTS, PLAN_MODE, REQUEST_DONE, TERMINAL_ANSWERS, type AgentId, type ClientMessage, type CoreMessage, type CoreUpdate, type ProjectPart, type ProjectParts } from "@comet/protocol"
import { join } from "node:path"
import cargo from "../../native/Cargo.toml"
import { Delegations } from "./delegate/delegations"
import { BACKGROUND_WAIT, DELEGATE_TOOLS, SUBMIT_OUTPUT } from "./delegate/tools"
import { openDesktop } from "./desktop"
import { DesktopClients } from "./desktop/clients"
import { Pusher, type PushSource } from "./desktop/push"
import { NOTIFY_USER } from "./desktop/notify"
import { OPEN_DIFF, OPEN_FILE } from "./desktop/view-pane"
import { antigravityAgent } from "./drivers/antigravity"
import { antigravityHome } from "./drivers/antigravity/home"
import { claudeAgent } from "./drivers/claude"
import { codexAgent } from "./drivers/codex"
import { createEngine } from "./engine"
import type { Driver, DriverHost } from "./engine/driver"
import { sendThreads } from "./engine/git/pull-requests"
import { sendSpace } from "./engine/git/space"
import { listWorktrees } from "./engine/git/worktrees"
import { serveMcp } from "./engine/mcp/server"
import { mcpSettings } from "./engine/mcp/settings"
import { discoverCommands } from "./engine/project/command-sources"
import { CommandsByFolder } from "./engine/project/commands"
import { Terminals } from "./engine/terminal/terminals"
import { snapshotFeature } from "./engine/terminal/vt"
import { findNamedFile, openableFile, openInEditor, readForView, readImageAsset } from "./engine/project/files"
import { listFiles, searchFiles } from "./engine/project/project-files"
import { checkFileExists, listFolders } from "./engine/project/fs"
import { consumeLaunch } from "./engine/project/launch"
import { findIconFiles, readIconAsset } from "./engine/project/project-icons"
import { isProjectFolder, requireProjectFolder } from "./engine/project/project-path"
import { loadSettings, saveSettings, updateSettings } from "./engine/project/settings"
import { skillManager } from "./engine/skills/manage"
import { errorMessage } from "./platform/errors"
import type { Socket } from "./platform/clients"
import { dispatch, type Handlers, type Send } from "./platform/handlers"
import { rasterized } from "./platform/raster"
import { PowerAssertion, type PowerAssertionOptions } from "./platform/power"
import { updateFor, watchReleases, type ReleaseSource } from "./platform/releases"
import { keychainKey, memoryKey } from "./platform/keychain"
import { DeviceStore } from "./platform/remote/auth"
import { RemoteBridge } from "./platform/remote/bridge"
import type { TailscaleProvider } from "./platform/remote/tailscale"
import { applySocketMode, cleanupSocketFiles } from "./platform/socket"
import { answerHello, CLOSE_CORE_STOPPED, CLOSE_NO_HELLO, CORE_STOPPED, HANDSHAKE_TIMEOUT_MS, NO_HELLO, type CoreVersions } from "./platform/handshake"
import { startPlugins } from "./plugins"
import { pluginManager } from "./plugins/manage"
import { runForPlugin } from "./plugins/runs"
import { watchInstalls, watchSettings } from "./plugins/watch"
import { SHOW } from "./visuals/show"

export const CORE_VERSION: string = cargo.package.version
const MCP_PATH = "/mcp"
const MAKERS: Record<AgentId, (host: DriverHost) => Driver> = { claude: claudeAgent, codex: codexAgent, antigravity: antigravityAgent }
// `done` always names its request, so only the other answers get the `reqId` here.
type Correlated<M = CoreMessage> = M extends { readonly type: infer T extends string } ? ("reqId" extends keyof M ? Exclude<T, "done"> : never) : never
const CORRELATED: Record<Correlated, true> = {
  "review": true, "file": true, "asset": true, "file.found": true, "files.listed": true, "files.found": true, "worktree.losses": true, "setups": true,
  "error": true, "fs.entries": true, "file.checked": true, "launch.consumed": true, "subagent.loaded": true, "mcp.server.saved": true, "devices.state": true, "terminal.screen": true,
}

const STOP_DELAY_MS = 20
// Exhaustive classification so every existing and future ClientMessage must choose whether remote devices may invoke it.
const REMOTE_LOCAL = [
  "agent.signIn", "file.open", "launch.consume", "core.stop",
  "devices.get", "devices.toggle", "devices.awake", "devices.pair.start", "devices.pair.cancel",
  "devices.pair.approve", "devices.pair.decline", "devices.rename", "devices.remove",
] as const satisfies readonly ClientMessage["type"][]
const REMOTE_IGNORE = ["terminal.host"] as const satisfies readonly ClientMessage["type"][]
const REMOTE_ALLOW = [
  "hello", "cancel", "settings.update", "project.get", "mcp.get", "mcp.toggle",
  "agents.get", "usage.get", "agent.update", "agent.install", "agent.cancel", "thread.resume",
  "terminal.open", "terminal.resize", "terminal.clear", "terminal.read",
  "commands.save", "commands.remove", "commands.run", "commands.stop",
  "review.get", "tab.reopen", "tabs.save", "thread.load", "thread.older", "window.focus",
  "file.find", "file.read", "asset.get", "fs.list", "file.check", "core.status",
  "session.send", "queue.send", "queue.remove", "queue.resume", "files.list", "files.search",
  "session.interrupt", "session.forceStop", "branch.restore", "tab.move",
  "worktree.check", "worktree.remove", "tasks.stop", "subagent.load", "setups.get",
  "thread.clear", "thread.rename", "thread.fork", "thread.rewind", "thread.delete",
  "permission.answer", "question.answer",
  "layout.get", "layout.visible", "panel.open", "panel.close", "setup.open",
  "plugin.command", "plugin.event", "plugins.reload", "plugins.get",
  "plugin.add", "plugin.remove", "plugins.update", "plugin.toggle", "plugin.setting",
  "skills.get", "skill.add", "skill.link", "skill.remove", "skills.update",
  "mcp.servers.get", "mcp.server.save", "mcp.server.remove", "mcp.server.enable",
  "mcp.server.signIn", "mcp.server.signInComplete", "mcp.server.signOut", "mcp.server.start", "mcp.server.cancel",
  "push.register",
] as const satisfies readonly ClientMessage["type"][]
type _CheckRemotePolicy = Exclude<
  ClientMessage["type"],
  (typeof REMOTE_LOCAL)[number] | (typeof REMOTE_IGNORE)[number] | (typeof REMOTE_ALLOW)[number]
> extends never ? true : never
const _remotePolicyComplete: _CheckRemotePolicy = true
void _remotePolicyComplete
const REMOTE_LOCAL_SET = new Set<string>(REMOTE_LOCAL)
const REMOTE_IGNORE_SET = new Set<string>(REMOTE_IGNORE)

type ClientOrigin = { readonly kind: "local" } | { readonly kind: "remote"; readonly deviceId: string }

export interface RemoteCoreOptions {
  readonly port?: number
  readonly bindAddresses?: readonly string[]
  readonly tailscale?: TailscaleProvider
  readonly backpressureLimit?: number
}

export interface CoreServer {
  readonly socket: string
  readonly mcpPort: number
  remotePort(): number | undefined
  stop(): void
}

export interface CoreOptions {
  readonly unix: string
  readonly protocolVersion?: number
  readonly minProtocolVersion?: number
  readonly coreVersion?: string
  /** `restart` is true when the core should come back, as on an update. */
  readonly onShutdown?: (restart: boolean) => void
  readonly remote?: RemoteCoreOptions
  readonly power?: PowerAssertionOptions
  /** Where to look for a newer Comet. Without it, the core never looks. */
  readonly releases?: ReleaseSource
  /** The relay that passes notifications to paired devices. Without it, the core never pushes. */
  readonly push?: PushSource
}

interface ClientState {
  readonly origin: ClientOrigin
  readonly appVersion: string
  readonly reply: Send
  readonly requests: Map<string, AbortController>
}

// Clients reach the core through the local Unix socket (`0o600`), or the edge Tailscale bridge when enabled.
export function startCore({ unix, protocolVersion = PROTOCOL_VERSION, minProtocolVersion = MIN_PROTOCOL_VERSION, coreVersion = CORE_VERSION, onShutdown, remote, power: powerOptions, releases, push }: CoreOptions): CoreServer {
  const versions: CoreVersions = { min: minProtocolVersion, max: protocolVersion, coreVersion }
  const clients = new DesktopClients(), broadcast = clients.broadcast
  const project = <K extends ProjectPart>(dir: string, part: K, value: ProjectParts[K]) => ({ type: "project", project: dir, part, value }) as CoreMessage
  let settings = loadSettings()
  const report = (error: unknown) => broadcast({ type: "error", message: errorMessage(error) })
  const stale = (dir: string, part: ProjectPart) => void Promise.resolve(read(dir, part, broadcast)).catch(report)
  const engine = createEngine(broadcast, { coreVersion, compactIdle: () => settings.threads.compactIdle }, {
    makers: MAKERS, legacyAntigravityDir: join(antigravityHome(), "threads"),
    modelsChanged: () => { for (const dir of new Set(desktop.store.saved.tabs.map((t) => t.project))) stale(dir, "models") },
  })
  engine.registerTools(...DELEGATE_TOOLS, BACKGROUND_WAIT, SUBMIT_OUTPUT, SHOW, OPEN_FILE, OPEN_DIFF, NOTIFY_USER)
  const { agents, mcp: mcpGateway, tools, store: loopStore } = engine
  const delegations = new Delegations(agents, { tools, gateway: mcpGateway })
  // The terminals that each connection that answers its terminals itself has opened.
  const answeredByClient = new Map<Send, Set<string>>()
  const terminalWatchers = new Map<string, Set<Socket>>()
  const replyToSocket = new WeakMap<Send, Socket>()
  const wsState = new Map<Socket, ClientState>()
  const terminals = new Terminals(
    {
      output: (id, data) => clients.sendBinaryTo(terminalWatchers.get(id) ?? [], encodePtyOutput(id, data)),
      exit: (id, ended) => broadcast({ type: "terminal.exit", id, ...ended }),
    },
    { answering: (id) => ![...answeredByClient.values()].some((ids) => ids.has(id)) },
  )
  const commands = new CommandsByFolder((dir, list) => broadcast(project(dir, "commands", list)), terminals)
  // As with the MCP sign-ins, a Comet with its own COMET_HOME leaves the Keychain alone.
  const noticesChanged = () => { if (!stopped) { updatePower(); pusher?.wake() } }
  const deviceStore = new DeviceStore(undefined, process.env.COMET_HOME ? memoryKey() : keychainKey("Comet push registration key"), noticesChanged)
  const power = new PowerAssertion(powerOptions)
  let ui: ReturnType<typeof startPlugins> | undefined
  const binaryReplies = new WeakMap<Send, (frame: Uint8Array) => void>()
  // A client of another Ghostty commit may not read this core's snapshots, as during an update with turns running.
  const snapshotReaders = new WeakSet<Send>(), doneReaders = new WeakSet<Send>(), partialReaders = new Set<Socket>()
  const startedAt = Date.now()
  let draining = false, stopped = false, shutdownRequested = false, drainWaiting = false, intentionalStop = false
  let update: CoreUpdate | undefined
  const activeWorkCount = () => desktop.sessions.activeTurnCount() + (ui?.plugins.activeRunCount() ?? 0)
  let remoteEnabled = () => deviceStore.enabled
  const pusher = push && new Pusher({
    ...push, notices: () => desktop.sessions.notices(), devices: () => (remoteEnabled() ? deviceStore.list() : []),
    dropPush: (deviceId) => deviceStore.setPush(deviceId, undefined), changed: () => { if (!stopped) updatePower() },
  })
  const updatePower = () => power.update({ keepAwake: activeWorkCount() > 0 || !!pusher?.holding(), stayAwakePluggedIn: remoteEnabled() && deviceStore.stayAwakePluggedIn })
  const statusFor = (client: ClientState | undefined): CoreMessage => {
    // Only someone at the Mac can install an update, and a device's app has version numbers of its own.
    const news = client?.origin.kind === "local" ? updateFor(client.appVersion, update) : undefined
    return { type: "core.status", pid: process.pid, version: coreVersion, startedAt, activeTurns: activeWorkCount(), clients: clients.size, draining, ...(news ? { update: news } : {}) }
  }
  const publishStatus = () => { for (const client of wsState.values()) client.reply(statusFor(client)) }
  const requestShutdown = () => {
    if (shutdownRequested) return
    shutdownRequested = true
    const finish = () => { if (onShutdown) onShutdown(!intentionalStop); else core.stop() }
    // Flush the 4002 close frame before tearing down the socket, so every client stays stopped instead of respawning.
    if (intentionalStop && clients.size > 0) {
      clients.closeAll(CLOSE_CORE_STOPPED, CORE_STOPPED)
      setTimeout(finish, STOP_DELAY_MS)
    } else finish()
  }
  // A turn's Git capture runs after the turn ends. Draining waits for it, then checks that no work started meanwhile.
  const maybeFinishDrain = () => {
    if (stopped || !draining || drainWaiting || activeWorkCount() > 0) return
    drainWaiting = true
    void desktop.turns.whenSettled(10_000).finally(() => {
      drainWaiting = false
      if (!stopped && draining && activeWorkCount() === 0) requestShutdown()
    })
  }
  const onWorkChanged = () => { if (stopped) return; updatePower(); pusher?.wake(); publishStatus(); maybeFinishDrain() }

  const desktop = openDesktop({
    broadcast, terminals, agents, loopStore, delegations, tools, mcpGateway,
    tabClosed: (tabId) => { clients.forget(tabId); ui?.dropTab(tabId) },
    projectClosed: (dir) => mcpGateway.release(dir),
    worktreeGoing: (root) => { commands.stopInside(root); ui?.plugins.closeRunsIn(root) },
    turnEnded: (tabId, threadKey, outcome) => ui?.plugins.turnEnded(tabId, threadKey, outcome),
    tabMoved: (tabId) => void ui?.layouts.resend(tabId).catch(report),
    tabsChanged: () => ui?.layouts.sendVisible(),
    stale,
    threadShown: (tabId, threadKey) => ui?.plugins.threadShown(tabId, threadKey),
    binaryFor: (reply) => binaryReplies.get(reply),
    readsSnapshots: (reply) => snapshotReaders.has(reply),
    knowsPlanMode: (reply) => { const socket = replyToSocket.get(reply); return !socket || clients.knowsPlanMode(socket) },
    seedRows: (reply, tabId, items) => { const socket = replyToSocket.get(reply); return socket && clients.seedRows(socket, tabId, items) },
    terminalOpened: (reply, id) => {
      const socket = replyToSocket.get(reply)
      if (socket) {
        let watchers = terminalWatchers.get(id)
        if (!watchers) terminalWatchers.set(id, (watchers = new Set()))
        watchers.add(socket)
      }
      answeredByClient.get(reply)?.add(id)
    },
    onActiveTurnsChanged: onWorkChanged,
    onNoticesChanged: noticesChanged,
  })
  ui = startPlugins({
    broadcast, store: desktop.store, report,
    partial: (target) => (message) => { if (target === broadcast) clients.sendTo(partialReaders, message); else if (partialReaders.has(replyToSocket.get(target)!)) target(message) },
    openThread: (tabId, thread) => void desktop.sessions.openKey(tabId, thread).catch(report),
    run: (tabId, prompt, options) => runForPlugin(agents, desktop.store.tab(tabId), prompt, options),
    onActiveRunsChanged: onWorkChanged,
  })
  const { plugins, layouts } = ui
  const manager = pluginManager(broadcast)
  const skillLibrary = skillManager(broadcast, () => agents.forgetCommands())
  const mcpServers = mcpSettings(mcpGateway, broadcast)
  const stopWatching = watchInstalls((reason) => { manager.announce(); void (reason === "config" ? ui.configChanged() : ui.installChanged()).catch(report) })
  const stopWatchingSettings = watchSettings((plugin) => { manager.announce(); void ui.settingsChanged(plugin).catch(report) })

  const readers: { [K in ProjectPart]: (dir: string, reply: (value: ProjectParts[K]) => void, signal?: AbortSignal) => unknown } = {
    space: (dir, reply, signal) => sendSpace(dir, reply, signal),
    commands: (dir, reply) => reply(commands.of(dir).list()),
    commandSources: (dir, reply) => discoverCommands(dir, new Set(commands.of(dir).list().map((c) => c.command))).then(reply),
    threads: (dir, reply) => sendThreads(dir, () => desktop.threads.list(dir), reply),
    worktrees: (dir, reply) => listWorktrees(dir).then(reply),
    icons: (dir, reply) => findIconFiles(dir).then(reply),
    skills: (dir, reply) => agents.commands(dir).then(reply),
    plugins: (dir, reply) => plugins.contributions(dir, reply),
    models: (dir, reply) => agents.models(dir).then(reply),
  }
  const read = <K extends ProjectPart>(dir: string, part: K, reply: Send, signal?: AbortSignal) => readers[part](dir, (value) => reply(project(dir, part, value)), signal)

  const handlers: Handlers<ClientMessage["type"]> = {
    ...desktop.handlers,
    "settings.update": (m) => { settings = updateSettings(settings, m.change); saveSettings(settings); return broadcast({ type: "settings", settings }) },
    "project.get": (m, reply, signal) => read(m.project, m.part, reply, signal),
    "mcp.get": (m, reply) => mcpGateway.read(m.project, (servers) => reply({ type: "mcp", project: m.project, agent: m.agent, servers })),
    "mcp.toggle": (m, reply) => mcpGateway.toggle(m.project, m.name, m.enabled, (servers) => reply({ type: "mcp", project: m.project, agent: m.agent, servers }), m.fingerprint),
    "file.open": (m) => { const file = openableFile(m.project, m.path); if (!file) throw new Error(`Comet can only open a file that exists: ${m.path}`); return openInEditor(file, m.line) },
    "file.find": async (m, reply, signal) => reply({ type: "file.found", project: m.project, path: m.path, file: await findNamedFile(m.project, m.path, signal) }),
    "file.read": async (m, reply) => reply({ type: "file", project: m.project, path: m.path, file: await readForView(m.project, m.path, m.stamp) }),
    "asset.get": async (m, reply) => {
      // A gone folder or an unreadable file answers missing, so the asking view stops waiting.
      const project = m.project && isProjectFolder(m.project) ? m.project : undefined
      let asset: { readonly mediaType: string; readonly data: string } | undefined
      try {
        if (m.kind === "project-icon") asset = project ? await readIconAsset(project, m.path) : undefined
        else asset = await readImageAsset(m.path, project)
        if (asset && m.raster) asset = await rasterized(asset)
      } catch {
        asset = undefined
      }
      reply({ type: "asset", key: m.key, ...(asset ? asset : { missing: true }) })
    },
    "fs.list": async (m, reply) => reply({ type: "fs.entries", ...(await listFolders(m.path, m.includeHidden)) }),
    "file.check": (m, reply) => reply({ type: "file.checked", ...(m.project ? { project: m.project } : {}), path: m.path, exists: checkFileExists(m.path, m.project) }),
    "launch.consume": (m, reply) => reply({ type: "launch.consumed", ...consumeLaunch(m.dir, m.id) }),
    "commands.save": (m) => commands.of(m.project).save(m.name, m.processes, m.replacing),
    "commands.remove": (m) => commands.of(m.project).remove(m.ids),
    "commands.run": (m) => commands.of(m.project).run(m.ids),
    "commands.stop": (m) => commands.of(m.project).stop(m.ids),
    "agents.get": (_, reply) => agents.send(reply),
    "usage.get": () => agents.refreshUsage(),
    "agent.update": (m) => agents.run(m.agent, "update"),
    "agent.install": (m) => agents.run(m.agent, "install"),
    "agent.signIn": (m) => agents.run(m.agent, "signIn"),
    "agent.cancel": (m) => agents.cancel(m.agent),
    "window.focus": (m, reply) => layouts.setClientFocus(replyToSocket.get(reply) ?? reply, m.focused),
    "files.list": async (m, reply, signal) => reply({ type: "files.listed", project: m.project, ...await listFiles(m.project, m.stamp, signal) }),
    "files.search": async (m, reply, signal) => reply({ type: "files.found", project: m.project, query: m.query, paths: await searchFiles(m.project, m.query, signal) }),
    "setups.get": (m, reply) => plugins.setups(m.project, (setups) => reply({ type: "setups", setups })),
    "layout.get": (m, reply) => layouts.send(m.tabId, reply),
    "layout.visible": (m, reply) => layouts.setClientVisible(replyToSocket.get(reply) ?? reply, m.tabId, m.views),
    "panel.open": (m) => layouts.openPanel(m.tabId, m.panel, m.params),
    "panel.close": (m) => layouts.closePanel(m.tabId, m.id),
    "setup.open": (m) => layouts.openSetup(m.tabId, m.setup),
    "plugin.command": (m) => plugins.command(m.tabId, desktop.store.projectOf(m.tabId), m.command, m.input),
    "plugin.event": (m) => plugins.event(m.plugin, m.handler, m.args),
    "plugins.reload": () => ui.reload(),
    "plugins.get": (_, reply) => manager.list(reply),
    "plugin.add": (m, reply) => manager.add(m.source, reply),
    "plugin.remove": (m, reply) => manager.remove(m.name, reply),
    "plugins.update": (m, reply) => manager.update(m.names, reply),
    "plugin.toggle": (m, reply) => manager.toggle(m.name, m.on, m.project, reply),
    "plugin.setting": (m, reply) => manager.setting(m.name, m.key, m.value, reply),
    "skills.get": (_, reply) => skillLibrary.list(reply),
    "skill.add": (m, reply) => skillLibrary.add(m.source, reply),
    "skill.link": (m, reply) => skillLibrary.link(m.name, m.source, m.agent, reply),
    "skill.remove": (m, reply) => skillLibrary.remove(m.names, reply),
    "skills.update": (m, reply) => skillLibrary.update(m.source, reply),
    "mcp.servers.get": (_, reply) => mcpServers.list(reply),
    "mcp.server.save": (m, reply) => mcpServers.save(m.previous, m.name, m.form, reply),
    "mcp.server.remove": (m, reply) => mcpServers.remove(m.name, reply),
    "mcp.server.enable": (m, reply) => mcpServers.enable(m.name, m.enabled, reply),
    "mcp.server.signIn": (m, reply) => mcpServers.signIn(m.name, m.redirectUri, reply),
    "mcp.server.signInComplete": (m) => mcpServers.completeSignIn(m.name, m.state, m.code, m.error),
    "mcp.server.signOut": (m, reply) => mcpServers.signOut(m.name, reply),
    "mcp.server.cancel": (m) => mcpServers.cancel(m.name),
    "mcp.server.start": (m, reply) => mcpServers.start(m.name, reply),
    "devices.get": async (_, reply) => { await remoteBridge.refresh(); reply({ type: "devices.state", state: remoteBridge.state() }) },
    "devices.toggle": (m) => { try { remoteBridge.setEnabled(m.enabled) } finally { updatePower(); pusher?.wake() } },
    "devices.awake": (m) => { remoteBridge.setStayAwakePluggedIn(m.stayAwakePluggedIn); updatePower() },
    "devices.pair.start": () => { remoteBridge.startPairing() },
    "devices.pair.cancel": () => { remoteBridge.cancelPairing() },
    "devices.pair.approve": (m) => { remoteBridge.approvePairing(m.id, m.name) },
    "devices.pair.decline": (m) => { remoteBridge.declinePairing(m.id) },
    "devices.rename": (m) => { remoteBridge.renameDevice(m.id, m.name) },
    "devices.remove": (m) => { remoteBridge.removeDevice(m.id); updatePower(); pusher?.wake() },
    "push.register": (m, reply) => {
      const { origin } = wsState.get(replyToSocket.get(reply)!)!
      if (origin.kind === "local") throw new Error("Only a paired device can register for notifications.")
      deviceStore.setPush(origin.deviceId, m.push)
      updatePower(); pusher?.wake()
    },
    "core.status": (_, reply) => reply(statusFor(wsState.get(replyToSocket.get(reply)!))),
    "core.stop": (m) => {
      draining = true
      // A restart, as an update asks for, does not undo a stop the user asked for.
      intentionalStop ||= !m.restart
      publishStatus()
      if (!m.whenIdle) setTimeout(requestShutdown, STOP_DELAY_MS)
      else if (activeWorkCount() === 0) setTimeout(maybeFinishDrain, STOP_DELAY_MS)
    },
    hello: () => { throw new Error("The handshake already happened on this connection.") },
    cancel: () => undefined,
  }

  const awaitingHello = new Map<Socket, { readonly timer: ReturnType<typeof setTimeout>; readonly origin: ClientOrigin }>()
  const handle = async (message: ClientMessage, reply: Send, signal: AbortSignal | undefined, origin: ClientOrigin) => {
    if (origin.kind === "remote") {
      if (REMOTE_LOCAL_SET.has(message.type)) throw new Error("Only the Mac running Comet can do that.")
      if (REMOTE_IGNORE_SET.has(message.type)) return
      if (message.type === "mcp.server.signIn" && !message.redirectUri) {
        throw new Error("Only the Mac running Comet can open a local browser sign-in.")
      }
    }
    if ("project" in message && message.project !== undefined && message.type !== "plugin.toggle" && message.type !== "asset.get" && message.type !== "file.check") requireProjectFolder(message.project)
    return dispatch(handlers, message, reply, signal)
  }

  const attachClient = (ws: Socket, origin: ClientOrigin) => {
    const timer = setTimeout(() => {
      awaitingHello.delete(ws)
      ws.close(CLOSE_NO_HELLO, NO_HELLO)
    }, HANDSHAKE_TIMEOUT_MS)
    awaitingHello.set(ws, { timer, origin })
  }

  const detachClient = (ws: Socket) => {
    const pending = awaitingHello.get(ws)
    if (pending) {
      clearTimeout(pending.timer)
      awaitingHello.delete(ws)
      return
    }
    const state = wsState.get(ws)
    if (state) {
      desktop.tabs.forgetClient(state.reply)
      mcpServers.forgetClient(state.reply)
      for (const controller of state.requests.values()) controller.abort()
      answeredByClient.delete(state.reply)
      wsState.delete(ws)
    }
    layouts.forgetClient(ws)
    for (const [id, watchers] of [...terminalWatchers]) {
      if (!watchers.delete(ws)) continue
      if (watchers.size === 0) {
        terminalWatchers.delete(id)
        terminals.unwatch(id)
      }
    }
    partialReaders.delete(ws)
    clients.remove(ws)
    if (clients.empty) terminals.unwatchAll()
    else if (!stopped) publishStatus()
  }

  const handleClientMessage = (ws: Socket, raw: string | Uint8Array) => {
    const pending = awaitingHello.get(ws)
    if (pending) {
      clearTimeout(pending.timer)
      awaitingHello.delete(ws)
      const { welcome, close, features = [], appVersion = "" } = answerHello(typeof raw === "string" ? raw : undefined, versions)
      ws.send(JSON.stringify(welcome))
      if (close) return ws.close(close.code, close.reason)
      clients.add(ws, { planMode: features.includes(PLAN_MODE) })
      const reply = clients.replyTo(ws)
      replyToSocket.set(reply, ws)
      binaryReplies.set(reply, clients.replyBinaryTo(ws))
      wsState.set(ws, { origin: pending.origin, appVersion, reply, requests: new Map() })
      if (!features.includes(TERMINAL_ANSWERS)) answeredByClient.set(reply, new Set())
      const snapshots = snapshotFeature()
      if (snapshots && features.includes(snapshots)) snapshotReaders.add(reply)
      if (features.includes(REQUEST_DONE)) doneReaders.add(reply)
      if (features.includes(PARTIAL_LAYOUTS)) partialReaders.add(ws)
      reply({ type: "settings", settings })
      plugins.resend(reply)
      void desktop.tabs.greet(reply, features.includes(HISTORY_ON_REQUEST))
      agents.send(reply)
      publishStatus()
      return
    }
    // A message can race in after a refused hello while the close finishes. It must never reach a handler.
    const state = wsState.get(ws)
    if (!state) return
    const { origin, reply } = state
    if (typeof raw !== "string") {
      try {
        const frame = decodePtyFrame(raw)
        if (frame.type === "terminal.input") desktop.terminals.inputBytes(frame.id, frame.data)
        else if (frame.type === "terminal.taken") desktop.terminals.taken(frame.id, frame.bytes)
      } catch (error) { reply({ type: "error", message: errorMessage(error) }) }
      return
    }
    let message: ClientMessage
    try { message = JSON.parse(String(raw)) } catch { return reply({ type: "error", message: "The message is not valid JSON." }) }
    if (message.type === "cancel") {
      const controller = state.requests.get(message.reqId)
      if (controller) { state.requests.delete(message.reqId); controller.abort() }
      return
    }
    const reqId = "reqId" in message && typeof message.reqId === "string" ? message.reqId : undefined
    if (!reqId) return void handle(message, reply, undefined, origin).catch((error) => reply({ type: "error", message: errorMessage(error) }))
    const controller = new AbortController()
    state.requests.set(reqId, controller)
    let answered = false
    const scopedReply: Send = (msg) => {
      if (controller.signal.aborted) return
      answered = true
      reply(Object.hasOwn(CORRELATED, msg.type) && !("reqId" in msg && msg.reqId !== undefined) ? ({ ...msg, reqId } as CoreMessage) : msg)
    }
    replyToSocket.set(scopedReply, ws)
    handle(message, scopedReply, controller.signal, origin)
      .then(() => { if (!answered && !controller.signal.aborted && doneReaders.has(reply)) reply({ type: "done", reqId }) })
      .catch((error) => { if (!controller.signal.aborted) reply({ type: "error", message: errorMessage(error), reqId }) })
      .finally(() => { if (state.requests.get(reqId) === controller) state.requests.delete(reqId) })
  }

  const remoteBridge = new RemoteBridge({
    store: deviceStore,
    ...(remote ?? {}),
    onAuthenticated: (ws, deviceId) => attachClient(ws, { kind: "remote", deviceId }),
    onMessage: (ws, raw) => handleClientMessage(ws, raw),
    onClose: (ws) => detachClient(ws),
    onStateChanged: (state) => {
      if (stopped) return
      const locals = [...wsState].filter(([, s]) => s.origin.kind === "local").map(([ws]) => ws)
      clients.sendTo(locals, { type: "devices.state", state })
    },
  })
  remoteEnabled = () => remoteBridge.state().enabled
  remoteBridge.start()
  updatePower()
  pusher?.start()

  const server = Bun.serve({
    unix,
    fetch(request, server) {
      return server.upgrade(request) ? undefined : new Response("Expected a WebSocket", { status: 426 })
    },
    websocket: {
      maxPayloadLength: 256 * 1024 * 1024,
      backpressureLimit: 0,
      // A client gets nothing, and may send nothing else, until its hello names a protocol this core speaks.
      open: (ws) => attachClient(ws, { kind: "local" }),
      close: (ws) => detachClient(ws),
      message: (ws, raw) => handleClientMessage(ws, raw),
    },
  })

  applySocketMode(unix)

  // Agents call Comet's tools over loopback HTTP, with a per-session bearer token. This port never takes a client.
  const mcpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      // A tool call can run another agent's whole task, longer than Bun's idle request timeout.
      if (new URL(request.url).pathname === MCP_PATH) { srv.timeout(request, 0); return serveMcp(request, (auth) => tools.toolsFor(auth)) }
      return new Response("Not found", { status: 404 })
    },
  })
  engine.setToolsUrl(`http://127.0.0.1:${mcpServer.port}${MCP_PATH}`)

  const stopWatchingReleases = releases && watchReleases(coreVersion, (found) => { update = found; publishStatus() }, releases)

  const core: CoreServer = {
    socket: unix,
    mcpPort: mcpServer.port!,
    remotePort: () => remoteBridge.listeningPort(),
    stop() {
      if (stopped) return
      stopped = true
      for (const pending of awaitingHello.values()) clearTimeout(pending.timer)
      awaitingHello.clear()
      const run = (fn?: () => void) => {
        try { fn?.() } catch (error) { console.error(`Comet stop step failed: ${errorMessage(error)}`) }
      }
      // Tell connected clients whether this stop was intentional (4002) before tearing down the server.
      if (intentionalStop) run(() => clients.closeAll(CLOSE_CORE_STOPPED, CORE_STOPPED))
      run(() => remoteBridge.stop(intentionalStop))
      run(() => pusher?.stop())
      run(() => power.stop())
      run(() => desktop.stop())
      run(() => mcpServers.close())
      run(() => engine.close())
      run(stopWatching)
      run(stopWatchingSettings)
      run(stopWatchingReleases)
      run(() => plugins.stop())
      run(() => terminals.closeAll())
      run(() => server.stop(true))
      run(() => mcpServer.stop(true))
      run(() => cleanupSocketFiles(unix))
    },
  }
  return core
}
