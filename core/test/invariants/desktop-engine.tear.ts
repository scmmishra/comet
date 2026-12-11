import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { encodePtyOutput, type ClientMessage, type TabInfo, type ThreadItem } from "@comet/protocol"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DesktopClients } from "../../src/desktop/clients"
import { openDesktop, type Desktop } from "../../src/desktop"
import { threadRows } from "../../src/desktop/thread-rows"
import { Agents } from "../../src/engine/registry"
import { Terminals } from "../../src/engine/terminal/terminals"
import { LoopStore, loopDbPath } from "../../src/engine/store"
import { Delegations } from "../../src/delegate/delegations"
import { dispatch } from "../../src/platform/handlers"
import { ToolSessions } from "../../src/engine/mcp/sessions"
import { createInvariantAgent, ShadowDesktopClient, stripTransient, type LiveFakeSession } from "./desktop-fakes"

const TABS = ["t1", "t2"] as const
type Tab = (typeof TABS)[number]

type Act =
  | { op: "send"; tab: Tab; followUp?: "steer" | "queue" }
  | { op: "stream" | "tool" | "finish" | "interrupt" | "rename" | "fork" | "clear"; tab: Tab }
  | { op: "forceStop"; tab: Tab; unsent: boolean }
  | { op: "rewind"; tab: Tab; messageId: string; text: string }
  | { op: "switch"; active: Tab }
  | { op: "restart" }
  | { op: "reconnect" }

interface State { gone: Partial<Record<Tab, string[]>> }

interface Reply { refused: string | null }

// `greetBusy` is what the client knows before it loads the tab, from greet's catch-up alone.
interface TabView { items: ThreadItem[]; rows: ReturnType<typeof threadRows>; busy: boolean; greetBusy: boolean }

type User = Extract<ThreadItem, { type: "user" }>

class DesktopWorld {
  readonly home = mkdtempSync(join(tmpdir(), "comet-tear-"))
  readonly project = mkdtempSync(join(tmpdir(), "comet-tear-proj-"))
  readonly counter = { session: 0, msg: 0 }
  readonly codex = createInvariantAgent("codex", false, this.counter)
  readonly agy = createInvariantAgent("antigravity", true, this.counter)
  store!: LoopStore
  agents!: Agents
  clients!: DesktopClients
  desktop!: Desktop
  live!: ShadowDesktopClient
  // The tabs the live client has loaded: the front tab at greet, then each tab it brings to the front.
  hydrated = new Set<string>()
  // A new client's view after greet and hydrate, taken at the end of each step.
  fresh = new Map<string, TabView>()
  private sent = 0

  async boot(tabs?: TabInfo[]) {
    process.env.COMET_HOME = this.home
    this.store = new LoopStore(loopDbPath())
    this.clients = new DesktopClients()
    this.agents = new Agents(this.clients.broadcast, { compactIdle: () => false }, { codex: this.codex.make, antigravity: this.agy.make }, { store: this.store })
    this.desktop = openDesktop({
      broadcast: this.clients.broadcast,
      terminals: new Terminals({ output: (id, data) => this.clients.broadcastBinary(encodePtyOutput(id, data)), exit: (id, ended) => this.clients.broadcast({ type: "terminal.exit", id, ...ended }) }),
      agents: this.agents,
      loopStore: this.store,
      delegations: new Delegations(this.agents),
      tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
      tabClosed: (id) => this.clients.forget(id),
      worktreeGoing: () => {},
      tabsChanged: () => {},
      stale: () => {},
      turnEnded: () => {},
      threadShown: () => {},
    })
    await this.connect()
    if (tabs) await this.ask({ type: "tabs.save", tabs, active: tabs[0]!.id })
  }

  // As the server does on hello. A background tab loads only when the client brings it to the front.
  async connect() {
    this.live = new ShadowDesktopClient(this.clients)
    await this.desktop.tabs.greet(this.live.reply)
    this.hydrated = new Set(this.desktop.store.frontTab() ? [this.desktop.store.frontTab()!.id] : [])
  }

  // As the server does when a socket closes.
  disconnect(client: ShadowDesktopClient) {
    client.disconnect()
    this.desktop.tabs.forgetClient(client.reply)
  }

  shutdown() {
    this.desktop.stop()
    this.agents.close()
    this.store.close()
  }

  // The server sends a handler's error to the client as a reply, as here.
  readonly refused: string[] = []
  ask = async (message: ClientMessage): Promise<Reply> => {
    try {
      await dispatch(this.desktop.handlers, message, this.live.reply)
      return { refused: null }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      this.refused.push(`${message.type}: ${why}`)
      return { refused: why }
    }
  }
  tabs = () => this.desktop.store.saved.tabs
  sessionOf = (tab: string) => this.desktop.store.thread(tab).sessionId
  busy = (tab: string) => this.live.tab(tab).busy
  active = (tab: string): LiveFakeSession | undefined => {
    const sid = this.sessionOf(tab)
    return sid ? [...this.codex.activeSessions, ...this.agy.activeSessions].find((s) => s.sessionId === sid) : undefined
  }
  users = (tab: string) => this.live.tab(tab).items.filter((i): i is User => i.type === "user" && !i.steered && !i.selfStarted)
  nextText = () => `msg-${++this.sent}`

  async takeFresh() {
    const client = new ShadowDesktopClient(this.clients)
    await this.desktop.tabs.greet(client.reply)
    const greetBusy = new Map(this.tabs().map((t) => [t.id, client.tab(t.id).busy]))
    await this.desktop.tabs.hydrateAll(client.reply)
    this.fresh = new Map(this.tabs().map((t) => [t.id, { items: client.tab(t.id).items, rows: client.tab(t.id).rows, busy: client.tab(t.id).busy, greetBusy: greetBusy.get(t.id)! }]))
    this.disconnect(client)
  }

  async restart() {
    const before = this.tabs().map((t) => ({ id: t.id, title: t.title, sessionId: this.sessionOf(t.id), busy: this.busy(t.id), loaded: this.hydrated.has(t.id), items: stripTransient(this.live.tab(t.id).items) }))
    this.shutdown()
    await this.boot()
    for (const prev of before) {
      expect(this.desktop.store.tab(prev.id).title, "restart-keeps-title").toEqual(prev.title)
      expect(this.sessionOf(prev.id), "restart-keeps-session").toEqual(prev.sessionId)
      if (!prev.busy && prev.sessionId && prev.loaded && this.hydrated.has(prev.id)) expect(stripTransient(this.live.tab(prev.id).items), "restart-keeps-items").toEqual(prev.items)
    }
  }

  async perform(a: Act): Promise<Reply> {
    const done = { refused: null }
    switch (a.op) {
      case "send": return this.ask({ type: "session.send", tabId: a.tab, text: this.nextText(), ...(a.followUp ? { followUp: a.followUp } : {}) })
      case "stream": this.active(a.tab)?.streamDelta(`chunk-${this.counter.msg} `); return done
      case "tool": this.active(a.tab)?.emitTool(`Tool${this.counter.msg}`); return done
      case "finish": this.active(a.tab)?.finishTurn(); return done
      case "interrupt": return this.ask({ type: "session.interrupt", tabId: a.tab })
      case "forceStop": {
        const active = this.active(a.tab)
        active?.holdNextInterrupt()
        if (a.unsent) active?.forceNextUnsent()
        await this.ask({ type: "session.interrupt", tabId: a.tab })
        return this.ask({ type: "session.forceStop", tabId: a.tab })
      }
      case "rename": return this.ask({ type: "thread.rename", tabId: a.tab, title: `Title ${this.counter.msg}` })
      case "rewind": return this.ask({ type: "thread.rewind", tabId: a.tab, messageId: a.messageId, restoreFiles: false })
      case "fork": return this.ask({ type: "thread.fork", tabId: a.tab })
      case "clear": return this.ask({ type: "thread.clear", tabId: a.tab })
      case "switch": {
        const reply = await this.ask({ type: "tabs.save", tabs: this.tabs(), active: a.active })
        if (reply.refused === null) this.hydrated.add(a.active)
        return reply
      }
      case "restart": await this.restart(); return done
      case "reconnect": this.disconnect(this.live); await this.connect(); return done
    }
  }

  close() {
    this.shutdown()
    rmSync(this.home, { recursive: true, force: true })
    rmSync(this.project, { recursive: true, force: true })
    delete process.env.COMET_HOME
  }
}

const replaces = (a: Act) => a.op === "restart" || a.op === "reconnect"

const deskHost = host<DesktopWorld, Act, Reply, unknown>({
  clock: "virtual",
  async open() {
    const world = new DesktopWorld()
    const tab = (id: Tab, agent: TabInfo["agent"]): TabInfo => ({ id, title: `Tab ${id}`, project: world.project, terminals: [], agent, model: "default", permissionMode: "default" })
    await world.boot([tab("t1", "codex"), tab("t2", "antigravity")])
    return world
  },
  act: (world, a) => world.perform(a),
  // A client message and a driver event each arrive in their own I/O callback, so their microtasks
  // never interleave. Starting a round's actions in one tick finds races production cannot reach.
  // A restart or a reconnect swaps the Desktop or the client the other action holds, so it runs alone.
  async round(world, actions) {
    const replies: Promise<Reply>[] = []
    for (const a of actions) {
      replies.push(world.perform(a))
      if (replaces(a)) await replies.at(-1)
      await new Promise((resolve) => setImmediate(resolve))
    }
    return Promise.all(replies)
  },
  settle: (world) => world.takeFresh(),
  observe: (world) => ({
    tabs: Object.fromEntries(world.tabs().map((t) => [t.id, { busy: world.busy(t.id), session: world.sessionOf(t.id) ?? null, items: world.live.tab(t.id).items.length }])),
    refused: world.refused.length,
  }),
  close: (world) => world.close(),
})

export default test<Act, State, { desk: typeof deskHost }>({
  id: "desktop-engine",
  description: "Desktop, Engine, LoopStore and DesktopClients agree on every tab's thread",
  maxSteps: 30,
  concurrency: 2,
  hosts: { desk: deskHost },
  state: () => ({ gone: {} }),
  choices(w): Choice<Act>[] {
    const world = w.apps.desk
    const out: Choice<Act>[] = [choice<Act>({ op: "restart" }, 1), choice<Act>({ op: "reconnect" }, 1)]
    for (const tab of TABS) {
      out.push(choice<Act>({ op: "switch", active: tab }, 1))
      if (world.busy(tab)) {
        out.push(
          choice<Act>({ op: "send", tab, followUp: "steer" }, 2),
          choice<Act>({ op: "send", tab, followUp: "queue" }, 2),
          choice<Act>({ op: "stream", tab }, 2),
          choice<Act>({ op: "tool", tab }, 1),
          choice<Act>({ op: "finish", tab }, 3),
          choice<Act>({ op: "interrupt", tab }, 1),
          choice<Act>({ op: "forceStop", tab, unsent: false }, 1),
          choice<Act>({ op: "forceStop", tab, unsent: true }, 1),
        )
        continue
      }
      out.push(choice<Act>({ op: "send", tab }, 4))
      if (!world.sessionOf(tab)) continue
      out.push(choice<Act>({ op: "rename", tab }, 1), choice<Act>({ op: "fork", tab }, 1), choice<Act>({ op: "clear", tab }, 1))
      if (!world.hydrated.has(tab)) continue
      for (const victim of world.users(tab).slice(1)) out.push(choice<Act>({ op: "rewind", tab, messageId: victim.id, text: victim.text }, 1))
    }
    return out
  },
  act(w, a) {
    w.hosts.desk.send(a)
  },
  // Desktop refuses a rewind or a clear that races a turn, so only one it took changes the thread.
  reply(w, sent, reply) {
    const a = sent.action
    if ((reply as Reply).refused !== null) return
    if (a.op === "rewind") w.state.gone[a.tab] = [...(w.state.gone[a.tab] ?? []), a.text]
    if (a.op === "clear") delete w.state.gone[a.tab]
  },
  check(w) {
    const world = w.apps.desk
    for (const tab of world.tabs()) {
      const view = world.live.tab(tab.id)
      const fresh = world.fresh.get(tab.id)
      if (fresh) {
        expect(fresh.greetBusy, "greet-busy-matches-live").toEqual(view.busy)
        expect(fresh.busy, "fresh-busy-matches-live").toEqual(view.busy)
        expect(fresh.rows, "fresh-rows-match-items").toEqual(threadRows(fresh.items, fresh.busy))
      }
      if (!world.hydrated.has(tab.id)) continue
      expect(view.rows, "live-rows-match-items").toEqual(threadRows(view.items, view.busy))
      const ids = view.items.map((i) => i.id)
      assert(new Set(ids).size === ids.length, "unique-item-ids", `${tab.id} has duplicate item ids`)

      const sessionId = world.sessionOf(tab.id)
      if (!fresh || !sessionId || view.busy) continue
      const stored = stripTransient(world.store.history(world.desktop.store.agentOf(tab.id), sessionId))
      expect(stripTransient(view.items), "live-items-match-store").toEqual(stored)
      expect(stripTransient(fresh.items), "fresh-items-match-store").toEqual(stored)
      const gone = new Set(w.state.gone[tab.id as Tab] ?? [])
      for (const item of [...view.items, ...stored, ...fresh.items]) {
        assert(!(item.type === "user" && gone.has(item.text)), "rewound-stays-gone", `${tab.id}: rewound message "${item.type === "user" ? item.text : ""}" came back`)
      }
    }
  },
})
