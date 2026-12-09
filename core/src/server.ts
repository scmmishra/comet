import { type ClientMessage, type CoreMessage, type ProjectPart, type ProjectParts } from "@comet/protocol"
import { Agents } from "./engine/registry"
import { LoopStore } from "./engine/store"
import { discoverCommands } from "./command-sources"
import { CommandsByFolder } from "./commands"
import { Delegations } from "./delegate/delegations"
import { Clients } from "./clients"
import { errorMessage } from "./errors"
import { McpGateway } from "./engine/mcp/gateway"
import { SkillsRegistry } from "./engine/skills/registry"
import { findNamedFile, openableFile, openInEditor, readForView } from "./files"
import { dispatch, type Handlers, type Send } from "./handlers"
import { startPlugins } from "./plugins"
import { runForPlugin } from "./plugins/runs"
import { watchInstalls, watchSettings } from "./plugins/watch"
import { pluginManager } from "./plugins/manage"
import { searchFiles } from "./project-files"
import { sendThreads } from "./pull-requests"
import { findIconFiles, iconFile } from "./project-icons"
import { isProjectFolder, requireProjectFolder } from "./project-path"
import { loadSettings, saveSettings, updateSettings } from "./settings"
import { sendSpace } from "./space"
import { serveMcp } from "./tools/mcp"
import { ToolSessions } from "./tools/sessions"
import { openWindow } from "./window"
import { listWorktrees } from "./worktrees"

/** Where agents reach Comet's own tools, over MCP. */
const MCP_PATH = "/mcp"

/**
 * The largest message the core takes from the app. Bun's own limit, 16 MiB, is less than a message with images
 * comes to, and past it the link ends. The images have a limit of their own, so no message comes near this one.
 */
const MAX_MESSAGE_BYTES = 256 * 1024 * 1024

export interface CoreServer {
  readonly port: number
  stop(): void
}

/**
 * Starts the core's WebSocket server on loopback. Only a client that presents the token may connect,
 * because any local process can reach a loopback port. One core serves every project the window's
 * tabs work in.
 */
export function startCore({ token }: { readonly token: string }): CoreServer {
  const clients = new Clients()
  const broadcast = clients.broadcast
  const project = <K extends ProjectPart>(dir: string, part: K, value: ProjectParts[K]) => ({ type: "project", project: dir, part, value }) as CoreMessage

  let settings = loadSettings()
  const loopStore = new LoopStore()
  loopStore.importLegacyAntigravityThreads()
  void loopStore.sweepBlobs().catch(() => undefined)
  const agents = new Agents(broadcast, { compactIdle: () => settings.threads.compactIdle }, undefined, { store: loopStore })
  const mcpGateway = new McpGateway({ autoImport: !process.env.COMET_HOME })
  const skills = new SkillsRegistry({ discoverLegacy: !process.env.COMET_HOME })
  const report = (error: unknown) => broadcast({ type: "error", message: errorMessage(error) })
  // An agent reaches Comet's tools at the server's own port, which is known once it listens.
  let toolsUrl = ""
  const tools = new ToolSessions(() => toolsUrl)
  const window = openWindow({
    broadcast,
    agents,
    loopStore,
    delegations: new Delegations(agents),
    tools,
    mcpGateway,
    skills,
    tabClosed: (tabId) => {
      clients.forget(tabId)
      ui.dropTab(tabId)
    },
    worktreeGoing: (root) => {
      commands.stopInside(root)
    },
    turnEnded: (tabId, threadKey, outcome) => plugins.turnEnded(tabId, threadKey, outcome),
    tabsChanged: () => layouts.sendVisible(),
    stale: (dir, part) => void Promise.resolve(read(dir, part, broadcast)).catch(report),
    threadShown: (tabId, threadKey) => plugins.threadShown(tabId, threadKey),
  })
  const ui = startPlugins({ broadcast, openThread: (tabId, thread) => void window.sessions.openKey(tabId, thread).catch(report), run: (tabId, prompt, options) => runForPlugin(agents, window.store.tab(tabId), prompt, options), store: window.store, report })
  const { plugins, layouts } = ui
  const manager = pluginManager(broadcast)
  // A plugin installed or removed while Comet runs, such as with `comet plugin`, takes effect at once.
  const stopWatching = watchInstalls((reason) => void (reason === "config" ? ui.configChanged() : ui.reload()).catch(report))
  // A changed setting reaches the running plugin, which redraws what depends on it, without a reload.
  const stopWatchingSettings = watchSettings((plugin) => void plugins.settingsChanged(plugin).catch(report))
  const commands = new CommandsByFolder((dir, list) => broadcast(project(dir, "commands", list)))

  const requireFile = (dir: string, path: string) => {
    const file = openableFile(dir, path)
    if (!file) throw new Error(`Comet can only open a file that exists: ${path}`)
    return file
  }

  const readers: { [K in ProjectPart]: (dir: string, reply: (value: ProjectParts[K]) => void) => unknown } = {
    space: (dir, reply) => sendSpace(dir, reply),
    commands: (dir, reply) => reply(commands.of(dir).list()),
    commandSources: (dir, reply) => discoverCommands(dir, new Set(commands.of(dir).list().map((command) => command.command))).then(reply),
    threads: (dir, reply) => sendThreads(dir, () => window.threads.list(dir), reply),
    worktrees: (dir, reply) => listWorktrees(dir).then(reply),
    icons: (dir, reply) => findIconFiles(dir).then(reply),
    skills: (dir, reply) => skills.listByAgent(dir, agents.all().map((agent) => agent.id)).then(reply),
    plugins: (dir, reply) => plugins.contributions(dir).then(reply),
  }
  const read = <K extends ProjectPart>(dir: string, part: K, reply: Send) => readers[part](dir, (value) => reply(project(dir, part, value)))

  const handlers: Handlers<ClientMessage["type"]> = {
    ...window.handlers,
    "settings.update": (message) => {
      settings = updateSettings(settings, message.change)
      saveSettings(settings)
      return broadcast({ type: "settings", settings })
    },
    "project.get": (message, reply) => read(message.project, message.part, reply),
    "mcp.get": (message, reply) => mcpGateway.read(message.project, (servers) => reply({ type: "mcp", project: message.project, agent: message.agent, servers })),
    "mcp.toggle": (message, reply) => mcpGateway.toggle(message.project, message.name, message.enabled, (servers) => reply({ type: "mcp", project: message.project, agent: message.agent, servers })),
    "file.open": (message) => openInEditor(requireFile(message.project, message.path), message.line),
    "file.find": async (message, reply) => reply({ type: "file.found", project: message.project, path: message.path, file: await findNamedFile(message.project, message.path) }),
    "file.read": (message, reply) => reply({ type: "file", project: message.project, path: message.path, file: readForView(message.project, message.path) }),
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
    "files.search": async (message, reply) => reply({ type: "files.found", project: message.project, query: message.query, paths: await searchFiles(message.project, message.query) }),
    "setups.get": async (message, reply) => reply({ type: "setups", setups: await plugins.setups(message.project) }),
    "layout.get": (message) => layouts.send(message.tabId),
    "panel.open": (message) => layouts.openPanel(message.tabId, message.panel, message.params),
    "panel.close": (message) => layouts.closePanel(message.tabId, message.id),
    "setup.open": (message) => layouts.openSetup(message.tabId, message.setup),
    "plugin.command": (message) => plugins.command(message.tabId, window.store.projectOf(message.tabId), message.command, message.input),
    "plugin.event": (message) => plugins.event(message.plugin, message.handler, message.args),
    "plugins.reload": () => ui.reload(),
    "plugins.get": (_, reply) => manager.list(reply),
    "plugin.add": (message) => manager.add(message.source),
    "plugin.remove": (message) => manager.remove(message.name),
    "plugins.update": (message) => manager.update(message.names),
    "plugin.toggle": (message) => manager.toggle(message.name, message.on, message.project),
    "plugin.setting": (message) => manager.setting(message.name, message.key, message.value),
  }

  /** Runs one message. A failure, sync or async, reaches the client as an error. */
  const handle = async (message: ClientMessage, reply: Send) => {
    // Every message about a project's data names its folder. It is checked here, once. Turning a plugin
    // on or off names a project only when it is not everywhere, and the plugin manager checks it, so a
    // failure still sends Settings the plugins.
    if ("project" in message && message.type !== "plugin.toggle") requireProjectFolder(message.project)
    return dispatch(handlers, message, reply)
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      // An agent's session calls Comet's tools here, under the token Comet gave that session. A call runs
      // another agent's whole task, so it may stay open far longer than Bun lets an idle request.
      if (url.pathname === MCP_PATH) {
        server.timeout(request, 0)
        return serveMcp(request, (authorization) => tools.toolsFor(authorization))
      }
      if (url.searchParams.get("token") !== token) return new Response("Forbidden", { status: 403 })
      // A project's icon, for its avatar. Only an image inside a project folder is served.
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
      // No limit. Bun's own, 16 MiB, drops a small message that follows a large one the app is still reading.
      backpressureLimit: 0,
      open(ws) {
        clients.add(ws)
        const reply = clients.replyTo(ws)
        reply({ type: "settings", settings })
        plugins.resend()
        void window.tabs.greet(reply)
      },
      close(ws) {
        clients.remove(ws)
      },
      message(ws, raw) {
        const reply = clients.replyTo(ws)
        let message: ClientMessage
        try {
          message = JSON.parse(String(raw))
        } catch {
          return reply({ type: "error", message: "The message is not valid JSON." })
        }
        handle(message, reply).catch((error) => reply({ type: "error", message: errorMessage(error) }))
      },
    },
  })

  toolsUrl = `http://127.0.0.1:${server.port}${MCP_PATH}`

  return {
    port: server.port!,
    stop() {
      window.stop()
      agents.close()
      loopStore.close()
      mcpGateway.close()
      skills.close()
      stopWatching()
      stopWatchingSettings()
      plugins.stop()
      commands.stopAll()
      server.stop(true)
    },
  }
}
