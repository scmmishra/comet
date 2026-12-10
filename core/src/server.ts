import { decodePtyFrame, type AgentId, type ClientMessage, type CoreMessage, type ProjectPart, type ProjectParts } from "@comet/protocol"
import { join } from "node:path"
import { antigravityAgent } from "./drivers/antigravity"
import { antigravityHome } from "./drivers/antigravity/home"
import { claudeAgent } from "./drivers/claude"
import { codexAgent } from "./drivers/codex"
import { Delegations } from "./delegate/delegations"
import { DELEGATE, LIST_AGENTS } from "./delegate/tools"
import { createEngine } from "./engine"
import type { Driver, DriverHost } from "./engine/driver"
import { discoverCommands } from "./engine/project/command-sources"
import { CommandsByFolder } from "./engine/project/commands"
import { DesktopClients } from "./desktop/clients"
import { openDesktop } from "./desktop"
import { OPEN_DIFF, OPEN_FILE } from "./desktop/view-pane"
import { errorMessage } from "./platform/errors"
import { findNamedFile, openableFile, openInEditor, readForView } from "./engine/project/files"
import { dispatch, type Handlers, type Send } from "./platform/handlers"
import { startPlugins } from "./plugins"
import { runForPlugin } from "./plugins/runs"
import { watchInstalls, watchSettings } from "./plugins/watch"
import { pluginManager } from "./plugins/manage"
import { skillManager } from "./engine/skills/manage"
import { mcpSettings } from "./engine/mcp/settings"
import { searchFiles } from "./engine/project/project-files"
import { sendThreads } from "./engine/git/pull-requests"
import { findIconFiles, iconFile } from "./engine/project/project-icons"
import { isProjectFolder, requireProjectFolder } from "./engine/project/project-path"
import { loadSettings, saveSettings, updateSettings } from "./engine/project/settings"
import { sendSpace } from "./engine/git/space"
import { serveMcp } from "./engine/mcp/server"
import { SHOW } from "./visuals/show"
import { listWorktrees } from "./engine/git/worktrees"

const MCP_PATH = "/mcp"

const MAKERS: Record<AgentId, (host: DriverHost) => Driver> = {
  claude: claudeAgent,
  codex: codexAgent,
  antigravity: antigravityAgent,
}

const MAX_MESSAGE_BYTES = 256 * 1024 * 1024

export interface CoreServer {
  readonly port: number
  stop(): void
}

/** Any local process can reach a loopback port, so only a client that presents the token may connect. */
export function startCore({ token }: { readonly token: string }): CoreServer {
  const clients = new DesktopClients()
  const broadcast = clients.broadcast
  const project = <K extends ProjectPart>(dir: string, part: K, value: ProjectParts[K]) => ({ type: "project", project: dir, part, value }) as CoreMessage

  let settings = loadSettings()
  const report = (error: unknown) => broadcast({ type: "error", message: errorMessage(error) })
  const engine = createEngine(
    broadcast,
    { compactIdle: () => settings.threads.compactIdle },
    { makers: MAKERS, legacyAntigravityDir: join(antigravityHome(), "threads") },
  )
  engine.registerTools(LIST_AGENTS, DELEGATE, SHOW, OPEN_FILE, OPEN_DIFF)
  const { agents, mcp: mcpGateway, tools, store: loopStore } = engine
  const delegations = new Delegations(agents)
  const commands = new CommandsByFolder((dir, list) => broadcast(project(dir, "commands", list)))
  let ui: ReturnType<typeof startPlugins> | undefined
  let readProject: <K extends ProjectPart>(dir: string, part: K, reply: Send, signal?: AbortSignal) => unknown = () => undefined

  const desktop = openDesktop({
    broadcast,
    broadcastBinary: clients.broadcastBinary,
    agents,
    loopStore,
    delegations,
    tools,
    mcpGateway,
    tabClosed: (tabId) => {
      clients.forget(tabId)
      ui?.dropTab(tabId)
    },
    worktreeGoing: (root) => {
      commands.stopInside(root)
    },
    turnEnded: (tabId, threadKey, outcome) => ui?.plugins.turnEnded(tabId, threadKey, outcome),
    tabsChanged: () => ui?.layouts.sendVisible(),
    stale: (dir, part) => void Promise.resolve(readProject(dir, part, broadcast)).catch(report),
    threadShown: (tabId, threadKey) => ui?.plugins.threadShown(tabId, threadKey),
  })
  ui = startPlugins({
    broadcast,
    openThread: (tabId, thread) => void desktop.sessions.openKey(tabId, thread).catch(report),
    run: (tabId, prompt, options) => runForPlugin(agents, desktop.store.tab(tabId), prompt, options),
    store: desktop.store,
    report,
  })
  const { plugins, layouts } = ui
  const manager = pluginManager(broadcast)
  const skillLibrary = skillManager(broadcast, () => agents.forgetCommands())
  const mcpServers = mcpSettings(mcpGateway, broadcast)
  const stopWatching = watchInstalls((reason) => void (reason === "config" ? ui.configChanged() : ui.reload()).catch(report))
  const stopWatchingSettings = watchSettings((plugin) => void plugins.settingsChanged(plugin).catch(report))

  const requireFile = (dir: string, path: string) => {
    const file = openableFile(dir, path)
    if (!file) throw new Error(`Comet can only open a file that exists: ${path}`)
    return file
  }

  const readers: { [K in ProjectPart]: (dir: string, reply: (value: ProjectParts[K]) => void, signal?: AbortSignal) => unknown } = {
    space: (dir, reply, signal) => sendSpace(dir, reply, signal),
    commands: (dir, reply) => reply(commands.of(dir).list()),
    commandSources: (dir, reply) => discoverCommands(dir, new Set(commands.of(dir).list().map((command) => command.command))).then(reply),
    threads: (dir, reply) => sendThreads(dir, () => desktop.threads.list(dir), reply),
    worktrees: (dir, reply) => listWorktrees(dir).then(reply),
    icons: (dir, reply) => findIconFiles(dir).then(reply),
    skills: (dir, reply) => agents.commands(dir).then(reply),
    plugins: (dir, reply) => plugins.contributions(dir).then(reply),
  }
  const read = <K extends ProjectPart>(dir: string, part: K, reply: Send, signal?: AbortSignal) => readers[part](dir, (value) => reply(project(dir, part, value)), signal)
  readProject = read

  const handlers: Handlers<ClientMessage["type"]> = {
    ...desktop.handlers,
    "settings.update": (message) => {
      settings = updateSettings(settings, message.change)
      saveSettings(settings)
      return broadcast({ type: "settings", settings })
    },
    "project.get": (message, reply, signal) => read(message.project, message.part, reply, signal),
    "mcp.get": (message, reply) => mcpGateway.read(message.project, (servers) => reply({ type: "mcp", project: message.project, agent: message.agent, servers })),
    "mcp.toggle": (message, reply) => mcpGateway.toggle(message.project, message.name, message.enabled, (servers) => reply({ type: "mcp", project: message.project, agent: message.agent, servers })),
    "file.open": (message) => openInEditor(requireFile(message.project, message.path), message.line),
    "file.find": async (message, reply, signal) => reply({ type: "file.found", project: message.project, path: message.path, file: await findNamedFile(message.project, message.path, signal) }),
    "file.read": async (message, reply) => reply({ type: "file", project: message.project, path: message.path, file: await readForView(message.project, message.path) }),
    "commands.save": (message) => commands.of(message.project).save(message.name, message.processes, message.replacing),
    "commands.remove": (message) => commands.of(message.project).remove(message.ids),
    "commands.run": (message) => commands.of(message.project).run(message.ids),
    "commands.stop": (message) => commands.of(message.project).stop(message.ids),
    "agents.get": (_, reply) => agents.send(reply),
    "usage.get": () => agents.refreshUsage(),
    "agent.update": (message) => agents.run(message.agent, "update"),
    "agent.install": (message) => agents.run(message.agent, "install"),
    "agent.signIn": (message) => agents.run(message.agent, "signIn"),
    "agent.cancel": (message) => agents.cancel(message.agent),
    "window.focus": (message) => layouts.windowFocus(message.focused),
    "files.search": async (message, reply, signal) => reply({ type: "files.found", project: message.project, query: message.query, paths: await searchFiles(message.project, message.query, signal) }),
    "setups.get": async (message, reply) => reply({ type: "setups", setups: await plugins.setups(message.project) }),
    "layout.get": (message, reply) => layouts.send(message.tabId, reply),
    "panel.open": (message) => layouts.openPanel(message.tabId, message.panel, message.params),
    "panel.close": (message) => layouts.closePanel(message.tabId, message.id),
    "setup.open": (message) => layouts.openSetup(message.tabId, message.setup),
    "plugin.command": (message) => plugins.command(message.tabId, desktop.store.projectOf(message.tabId), message.command, message.input),
    "plugin.event": (message) => plugins.event(message.plugin, message.handler, message.args),
    "plugins.reload": () => ui.reload(),
    "plugins.get": (_, reply) => manager.list(reply),
    "plugin.add": (message) => manager.add(message.source),
    "plugin.remove": (message) => manager.remove(message.name),
    "plugins.update": (message) => manager.update(message.names),
    "plugin.toggle": (message) => manager.toggle(message.name, message.on, message.project),
    "plugin.setting": (message) => manager.setting(message.name, message.key, message.value),
    "skills.get": (_, reply) => skillLibrary.list(reply),
    "skill.add": (message) => skillLibrary.add(message.source),
    "skill.link": (message) => skillLibrary.link(message.name, message.source, message.agent),
    "skill.remove": (message) => skillLibrary.remove(message.names),
    "skills.update": (message) => skillLibrary.update(message.source),
    "mcp.servers.get": (_, reply) => mcpServers.list(reply),
    "mcp.server.save": (message, reply) => mcpServers.save(message.previous, message.name, message.form, reply),
    "mcp.server.remove": (message) => mcpServers.remove(message.name),
    "mcp.server.enable": (message) => mcpServers.enable(message.name, message.enabled),
    "mcp.server.signIn": (message) => mcpServers.signIn(message.name),
    "mcp.server.signOut": (message) => mcpServers.signOut(message.name),
    "mcp.server.cancel": (message) => mcpServers.cancel(message.name),
    "mcp.server.start": (message) => mcpServers.start(message.name),
    cancel: () => undefined,
  }

  const correlated = new Set<CoreMessage["type"]>(["review", "file", "file.found", "files.found", "worktree.losses", "setups", "error"])
  const inFlight = new Map<unknown, Map<string, AbortController>>()
  const replies = new Map<unknown, Send>()

  const handle = async (message: ClientMessage, reply: Send, signal?: AbortSignal) => {
    if ("project" in message && message.type !== "plugin.toggle") requireProjectFolder(message.project)
    return dispatch(handlers, message, reply, signal)
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      // A tool call can run another agent's whole task, longer than Bun's idle request timeout.
      if (url.pathname === MCP_PATH) {
        server.timeout(request, 0)
        return serveMcp(request, (authorization) => tools.toolsFor(authorization))
      }
      if (url.searchParams.get("token") !== token) return new Response("Forbidden", { status: 403 })
      if (url.pathname === "/project-icon") {
        const dir = url.searchParams.get("dir") ?? ""
        const icon = isProjectFolder(dir) ? iconFile(dir, url.searchParams.get("path") ?? "") : undefined
        return icon ? new Response(Bun.file(icon.path), { headers: { "content-type": icon.type, "cache-control": "no-cache" } }) : new Response("Not found", { status: 404 })
      }
      if (server.upgrade(request)) return undefined
      return new Response("Expected a WebSocket", { status: 426 })
    },
    websocket: {
      maxPayloadLength: MAX_MESSAGE_BYTES,
      backpressureLimit: 0,
      open(ws) {
        clients.add(ws)
        inFlight.set(ws, new Map())
        const reply = clients.replyTo(ws)
        replies.set(ws, reply)
        reply({ type: "settings", settings })
        plugins.resend(reply)
        void desktop.tabs.greet(reply)
      },
      close(ws) {
        const reply = replies.get(ws)
        if (reply) {
          desktop.tabs.forgetClient(reply)
          replies.delete(ws)
        }
        const requests = inFlight.get(ws)
        if (requests) {
          for (const controller of requests.values()) controller.abort()
          inFlight.delete(ws)
        }
        clients.remove(ws)
      },
      message(ws, raw) {
        const reply = replies.get(ws) ?? clients.replyTo(ws)
        if (typeof raw !== "string") {
          try {
            const frame = decodePtyFrame(raw)
            if (frame.type === "terminal.input") desktop.terminals.inputBytes(frame.id, frame.data)
            else if (frame.type === "terminal.taken") desktop.terminals.taken(frame.id, frame.bytes)
          } catch (error) {
            reply({ type: "error", message: errorMessage(error) })
          }
          return
        }
        let message: ClientMessage
        try {
          message = JSON.parse(String(raw))
        } catch {
          return reply({ type: "error", message: "The message is not valid JSON." })
        }
        const requests = inFlight.get(ws)
        if (message.type === "cancel") {
          const controller = requests?.get(message.reqId)
          if (controller) {
            requests!.delete(message.reqId)
            controller.abort()
          }
          return
        }
        const reqId = "reqId" in message && typeof message.reqId === "string" ? message.reqId : undefined
        if (!reqId) {
          handle(message, reply).catch((error) => reply({ type: "error", message: errorMessage(error) }))
          return
        }
        const controller = new AbortController()
        requests?.set(reqId, controller)
        const scopedReply: Send = (msg) => {
          if (controller.signal.aborted) return
          if (correlated.has(msg.type) && !("reqId" in msg && msg.reqId !== undefined)) reply({ ...msg, reqId } as CoreMessage)
          else reply(msg)
        }
        handle(message, scopedReply, controller.signal)
          .catch((error) => {
            if (!controller.signal.aborted) reply({ type: "error", message: errorMessage(error), reqId })
          })
          .finally(() => {
            if (requests?.get(reqId) === controller) requests.delete(reqId)
          })
      },
    },
  })

  engine.setToolsUrl(`http://127.0.0.1:${server.port}${MCP_PATH}`)

  return {
    port: server.port!,
    stop() {
      desktop.stop()
      mcpServers.close()
      engine.close()
      stopWatching()
      stopWatchingSettings()
      plugins.stop()
      commands.stopAll()
      server.stop(true)
    },
  }
}
