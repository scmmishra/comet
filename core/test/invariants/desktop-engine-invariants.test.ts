import { afterEach, expect, test } from "bun:test"
import { encodePtyOutput, type AgentId, type ClientMessage, type CoreMessage, type TabInfo, type ThreadEvent, type ThreadItem, type ThreadRow } from "@comet/protocol"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Socket } from "../../src/platform/clients"
import { DesktopClients } from "../../src/desktop/clients"
import { openDesktop, type Desktop } from "../../src/desktop"
import { threadRows } from "../../src/desktop/thread-rows"
import type { Driver, DriverHost, DriverSession, Rewound, DriverSessionConfig } from "../../src/engine/driver"
import { Agents } from "../../src/engine/registry"
import { Terminals } from "../../src/engine/terminal/terminals"
import { LoopStore, loopDbPath } from "../../src/engine/store"
import { Delegations } from "../../src/delegate/delegations"
import { dispatch } from "../../src/platform/handlers"
import { ToolSessions } from "../../src/engine/mcp/sessions"
import { until } from "../../src/test-support"
import { createRng } from "./prng"

interface ClientShadowTab {
  items: ThreadItem[]
  rows: ThreadRow[]
  busy: boolean
  sessionId?: string
  agent?: AgentId
  title?: string
}

class ShadowDesktopClient {
  private readonly tabMap = new Map<string, ClientShadowTab>()
  tabs: TabInfo[] = []
  readonly socket: Socket
  private readonly rawMessages: CoreMessage[] = []

  constructor(private readonly clients: DesktopClients) {
    this.socket = {
      send: (data) => {
        if (typeof data !== "string") return 1
        const msg = JSON.parse(data) as CoreMessage
        this.rawMessages.push(msg)
        this.apply(msg)
        return 1
      },
      close: () => {},
    }
    this.clients.add(this.socket)
  }

  tab(tabId: string): ClientShadowTab {
    let t = this.tabMap.get(tabId)
    if (!t) {
      t = { items: [], rows: [], busy: false }
      this.tabMap.set(tabId, t)
    }
    return t
  }

  replyFn(): (msg: CoreMessage) => void {
    return this.clients.replyTo(this.socket)
  }

  disconnect() {
    this.clients.remove(this.socket)
  }

  private apply(message: CoreMessage) {
    switch (message.type) {
      case "tabs":
        this.tabs = [...message.tabs]
        for (const t of message.tabs) {
          const s = this.tab(t.id)
          s.title = t.title
          s.agent = t.agent
        }
        break
      case "tab.title":
        this.tab(message.tabId).title = message.title
        this.tabs = this.tabs.map((t) => (t.id === message.tabId ? { ...t, title: message.title } : t))
        break
      case "thread.session": {
        const s = this.tab(message.tabId)
        s.sessionId = message.sessionId
        s.agent = message.agent
        break
      }
      case "session.history": {
        const s = this.tab(message.tabId)
        s.items = [...message.items]
        if (message.rows) s.rows = [...message.rows]
        s.busy = false
        break
      }
      case "session.rows":
        this.tab(message.tabId).rows = [...message.rows]
        break
      case "session.rows.patch": {
        const s = this.tab(message.tabId)
        s.rows = [...s.rows.slice(0, message.from), ...message.rows]
        break
      }
      case "session.event":
        this.applyEvent(message.tabId, message.event)
        break
    }
  }

  private applyEvent(tabId: string, event: ThreadEvent) {
    const s = this.tab(tabId)
    switch (event.kind) {
      case "item": {
        const idx = s.items.findIndex((i) => i.id === event.item.id)
        if (idx >= 0) s.items[idx] = event.item
        else s.items.push(event.item)
        break
      }
      case "text.delta": {
        const idx = s.items.findIndex((i) => i.id === event.id)
        const cur = idx >= 0 ? s.items[idx] : undefined
        if (cur?.type === "text") s.items[idx] = { ...cur, text: cur.text + event.delta }
        break
      }
      case "thought.delta": {
        const idx = s.items.findIndex((i) => i.id === event.id)
        const cur = idx >= 0 ? s.items[idx] : undefined
        if (cur?.type === "thinking") {
          s.items[idx] = { ...cur, text: (cur.text ?? "") + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) }
        }
        break
      }
      case "items.remove": {
        const ids = new Set(event.ids)
        s.items = s.items.filter((i) => !ids.has(i.id))
        break
      }
      case "status":
        s.busy = event.busy
        break
    }
  }
}

interface LiveFakeSession {
  readonly agentId: AgentId
  readonly emit: (event: ThreadEvent) => void
  readonly options: DriverSessionConfig
  get sessionId(): string | undefined
  get busy(): boolean
  get activeTextId(): string | undefined
  get activeText(): string
  streamDelta(chunk: string): void
  emitTool(name: string): void
  finishTurn(): void
  forceNextUnsent(): void
  holdNextInterrupt(): void
}

function createInvariantAgent(id: AgentId, mirrorBacked: boolean, counter: { session: number; msg: number }) {
  const activeSessions: LiveFakeSession[] = []
  const nativeHistory = new Map<string, ThreadItem[]>()
  const nativeTitles = new Map<string, string>()

  const make = (host: DriverHost): Driver => ({
    id,
    name: `Invariant ${id}`,
    features: mirrorBacked
      ? ["steer", "rewind", "fork", "rename", "delete"]
      : ["steer", "rewind", "live-rewind", "fork", "rename", "delete"],
    inspect: async () => host.publish({ state: "ready", models: [{ value: "default", label: "Default", description: "", efforts: [], fast: false, permissionModes: ["default"] }] }),
    refreshUsage: async () => {},
    open(_dir, emit, options): DriverSession {
      let busy = false
      let sessionId = options.resume
      let closed = false
      let openTextId: string | undefined
      let openText = ""
      let openUserId: string | undefined
      let holdInterrupt = false
      const unsentOnStop: { id: string; text: string }[] = []

      const recordNative = (item: ThreadItem) => {
        if (mirrorBacked || !sessionId) return
        const list = nativeHistory.get(sessionId) ?? []
        const idx = list.findIndex((i) => i.id === item.id)
        if (idx >= 0) list[idx] = item
        else list.push(item)
        nativeHistory.set(sessionId, list)
      }

      const startUserTurn = (text: string, steered = false) => {
        if (!sessionId) {
          sessionId = `${id}-s-${++counter.session}`
          if (!mirrorBacked) nativeHistory.set(sessionId, [])
          options.onSessionId(sessionId)
        }
        const msgId = `${id}-u-${++counter.msg}`
        const user: ThreadItem = { type: "user", id: msgId, text, at: Date.now(), ...(steered ? { steered: true } : {}) }
        recordNative(user)
        emit({ kind: "item", item: user })
        if (!busy) {
          busy = true
          openUserId = msgId
          emit({ kind: "status", busy: true })
        }
      }

      const flushText = () => {
        if (!openTextId) return
        const finalText: ThreadItem = { type: "text", id: openTextId, text: openText, done: true, at: Date.now() }
        recordNative(finalText)
        emit({ kind: "item", item: finalText })
        openTextId = undefined
        openText = ""
      }

      const handle: LiveFakeSession = {
        agentId: id,
        emit,
        options,
        get sessionId() {
          return sessionId
        },
        get busy() {
          return busy
        },
        get activeTextId() {
          return openTextId
        },
        get activeText() {
          return openText
        },
        streamDelta(chunk) {
          if (!busy || closed) return
          if (!openTextId) {
            openTextId = `${id}-txt-${++counter.msg}`
            openText = chunk
            emit({ kind: "item", item: { type: "text", id: openTextId, text: chunk, done: false } })
          } else {
            openText += chunk
            emit({ kind: "text.delta", id: openTextId, delta: chunk })
          }
        },
        emitTool(name) {
          if (!busy || closed) return
          const toolId = `${id}-tool-${++counter.msg}`
          const openTool: ThreadItem = { type: "tool", id: toolId, name, summary: "work", kind: "other", label: `Run ${name}` }
          const doneTool: ThreadItem = { ...openTool, result: { output: "ok", isError: false } }
          recordNative(openTool)
          emit({ kind: "item", item: openTool })
          recordNative(doneTool)
          emit({ kind: "item", item: doneTool })
        },
        finishTurn() {
          if (!busy || closed) return
          flushText()
          const res: ThreadItem = { type: "result", id: `result:${openUserId ?? ++counter.msg}`, durationMs: 5, isError: false }
          recordNative(res)
          emit({ kind: "item", item: res })
          busy = false
          openUserId = undefined
          emit({ kind: "status", busy: false })
        },
        forceNextUnsent() {
          unsentOnStop.push({ id: `unsent-${++counter.msg}`, text: "queued back" })
        },
        holdNextInterrupt() {
          holdInterrupt = true
        },
      }
      activeSessions.push(handle)

      return {
        get busy() {
          return busy
        },
        send(text) {
          startUserTurn(text, false)
        },
        steer(text) {
          if (!busy) return startUserTurn(text, false)
          startUserTurn(text, true)
        },
        interrupt: async () => {
          if (!busy || closed) return
          if (holdInterrupt) {
            holdInterrupt = false
            return
          }
          flushText()
          const res: ThreadItem = { type: "result", id: `result:${openUserId ?? ++counter.msg}`, durationMs: 5, isError: false, stopped: true }
          recordNative(res)
          emit({ kind: "item", item: res })
          busy = false
          openUserId = undefined
          emit({ kind: "status", busy: false })
        },
        forceStop: () => {
          if (!busy || closed) return false
          flushText()
          if (unsentOnStop.length) {
            options.onUnsent?.(unsentOnStop.splice(0))
          }
          const res: ThreadItem = { type: "result", id: `result:${openUserId ?? ++counter.msg}`, durationMs: 5, isError: false, stopped: true }
          recordNative(res)
          emit({ kind: "item", item: res })
          busy = false
          openUserId = undefined
          emit({ kind: "status", busy: false })
          return true
        },
        configure: async () => {},
        answerPermission: () => {},
        answerQuestion: () => {},
        ...(!mirrorBacked
          ? {
              rewind: async (messageId): Promise<Rewound> => {
                if (!sessionId) throw new Error("Not started")
                const items = nativeHistory.get(sessionId) ?? []
                const cut = items.findIndex((i) => i.id === messageId)
                if (cut < 0) return { empty: false }
                const kept = items.slice(0, cut)
                if (!kept.some((i) => i.type === "user")) {
                  nativeHistory.delete(sessionId)
                  return { empty: true }
                }
                nativeHistory.set(sessionId, kept)
                return { empty: false }
              },
            }
          : {}),
        close() {
          closed = true
          const idx = activeSessions.indexOf(handle)
          if (idx >= 0) activeSessions.splice(idx, 1)
        },
      }
    },
    threads: {
      list: async (checkouts) => (mirrorBacked ? checkouts.flatMap((dir) => host.mirror?.list(id, dir) ?? []) : []),
      history: async (_dir, threadId) => (mirrorBacked ? (host.mirror?.history(id, threadId) ?? []) : [...(nativeHistory.get(threadId) ?? [])]),
      context: async () => undefined,
      ...(!mirrorBacked
        ? {
            rename: async (_dir, threadId, title) => {
              nativeTitles.set(threadId, title)
            },
            fork: async (_dir, threadId, { messageId }) => {
              const items = nativeHistory.get(threadId) ?? []
              const newId = `${id}-s-${++counter.session}`
              if (messageId === undefined) {
                nativeHistory.set(newId, [...items])
              } else {
                const start = items.findIndex((i) => i.id === messageId && i.type === "user")
                let end = items.length
                for (let i = start + 1; i < items.length; i++) {
                  const it = items[i]!
                  if (it.type === "user" && !it.steered && !it.selfStarted) {
                    end = i
                    break
                  }
                }
                nativeHistory.set(newId, items.slice(0, end))
              }
              return newId
            },
            rewind: async (_dir, threadId, messageId): Promise<Rewound> => {
              const items = nativeHistory.get(threadId) ?? []
              const cut = items.findIndex((i) => i.id === messageId)
              if (cut < 0) return { empty: false }
              const kept = items.slice(0, cut)
              if (!kept.some((i) => i.type === "user")) {
                nativeHistory.delete(threadId)
                return { empty: true }
              }
              nativeHistory.set(threadId, kept)
              return { empty: false }
            },
            delete: async (_dir, threadId) => {
              nativeHistory.delete(threadId)
            },
          }
        : {}),
    },
    close() {},
  })

  return { make, activeSessions }
}

const TRANSIENT_TYPES = new Set<ThreadItem["type"]>(["permission", "question"])
const stripTransient = (items: readonly ThreadItem[]) => items.filter((item) => !TRANSIENT_TYPES.has(item.type))

const tempRoots: string[] = []
afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env.COMET_HOME
})

test("Desktop + Engine + LoopStore + DesktopClients uphold all state invariants across 35 randomized seeds", async () => {
  const sharedCounter = { session: 0, msg: 0 }
  const codexDriver = createInvariantAgent("codex", false, sharedCounter)
  const agyDriver = createInvariantAgent("antigravity", true, sharedCounter)

  for (let seed = 1; seed <= 35; seed++) {
    const rng = createRng(seed)
    const home = mkdtempSync(join(tmpdir(), "comet-inv-"))
    const proj = mkdtempSync(join(tmpdir(), "comet-inv-proj-"))
    tempRoots.push(home, proj)
    process.env.COMET_HOME = home

    let store!: LoopStore
    let agents!: Agents
    let clients!: DesktopClients
    let desktop!: Desktop
    let liveClient!: ShadowDesktopClient

    const boot = async (tabs?: TabInfo[], active?: string) => {
      store = new LoopStore(loopDbPath())
      clients = new DesktopClients()
      agents = new Agents(
        clients.broadcast,
        { coreVersion: "0.0.0", compactIdle: () => false },
        { codex: codexDriver.make, antigravity: agyDriver.make },
        { store },
      )
      desktop = openDesktop({
        broadcast: clients.broadcast,
        terminals: new Terminals({ output: (id, data) => clients.broadcastBinary(encodePtyOutput(id, data)), exit: (id, ended) => clients.broadcast({ type: "terminal.exit", id, ...ended }) }),
        agents,
        loopStore: store,
        delegations: new Delegations(agents),
        tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
        tabClosed: (id) => clients.forget(id),
        worktreeGoing: () => {},
        tabsChanged: () => {},
        stale: () => {},
        turnEnded: () => {},
        threadShown: () => {},
      })
      liveClient = new ShadowDesktopClient(clients)
      const reply = liveClient.replyFn()
      await desktop.tabs.greet(reply)
      await desktop.tabs.hydrateAll(reply)
      if (tabs) {
        await ask({ type: "tabs.save", tabs, active: active ?? tabs[0]!.id })
      }
    }

    const ask = async (message: ClientMessage) => {
      await dispatch(desktop.handlers, message, liveClient.replyFn())
    }

    const shutdown = () => {
      desktop.stop()
      agents.close()
      store.close()
    }

    const initialTabs: TabInfo[] = [
      { id: "t1", title: "Tab 1", project: proj, terminals: [], agent: "codex", model: "default", permissionMode: "default" },
      { id: "t2", title: "Tab 2", project: proj, terminals: [], agent: "antigravity", model: "default", permissionMode: "default" },
    ]
    await boot(initialTabs, "t1")

    const expectedRewoundGone = new Map<string, Set<string>>()
    const trace: string[] = []

    const activeForTab = (tabId: string): LiveFakeSession | undefined => {
      const sid = desktop.store.thread(tabId).sessionId
      if (!sid) return undefined
      return [...codexDriver.activeSessions, ...agyDriver.activeSessions].find((s) => s.sessionId === sid)
    }

    const assertAllInvariants = async (when: string) => {
      const freshClient = new ShadowDesktopClient(clients)
      const freshReply = freshClient.replyFn()
      await desktop.tabs.greet(freshReply)
      await desktop.tabs.hydrateAll(freshReply)

      for (const tab of desktop.store.saved.tabs) {
        const view = liveClient.tab(tab.id)
        const oracleRows = threadRows(view.items, view.busy)
        if (!Bun.deepEquals(view.rows, oracleRows)) {
          throw new Error(`seed=${seed} (${when}) tab=${tab.id}: patched rows != threadRows oracle.\ntrace=${trace.join(" -> ")}`)
        }
        const ids = view.items.map((i) => i.id)
        if (new Set(ids).size !== ids.length) {
          throw new Error(`seed=${seed} (${when}) tab=${tab.id}: duplicate item IDs.\ntrace=${trace.join(" -> ")}`)
        }

        const thread = desktop.store.thread(tab.id)
        if (thread.sessionId && !view.busy) {
          const agentId = desktop.store.agentOf(tab.id)
          const storeItems = stripTransient(store.history(agentId, thread.sessionId))
          const liveItems = stripTransient(view.items)
          const freshItems = stripTransient(freshClient.tab(tab.id).items)
          const freshRows = threadRows(freshClient.tab(tab.id).items, freshClient.tab(tab.id).busy)

          if (!Bun.deepEquals(liveItems, storeItems)) {
            throw new Error(`seed=${seed} (${when}) tab=${tab.id}: live items != LoopStore.history.\ntrace=${trace.join(" -> ")}`)
          }
          if (!Bun.deepEquals(freshItems, storeItems)) {
            throw new Error(`seed=${seed} (${when}) tab=${tab.id}: fresh client greet items != LoopStore.history.\ntrace=${trace.join(" -> ")}`)
          }
          if (!Bun.deepEquals(freshClient.tab(tab.id).rows, freshRows)) {
            throw new Error(`seed=${seed} (${when}) tab=${tab.id}: fresh client rows != oracle.\ntrace=${trace.join(" -> ")}`)
          }

          const gone = expectedRewoundGone.get(tab.id)
          if (gone) {
            for (const item of [...liveItems, ...storeItems, ...freshItems]) {
              if (item.type === "user" && gone.has(item.text)) {
                throw new Error(`seed=${seed} (${when}) tab=${tab.id}: rewound message "${item.text}" resurrected!`)
              }
            }
          }
        }
      }
      freshClient.disconnect()
    }

    let msgNum = 1
    try {
      for (let step = 0; step < 25; step++) {
        const tabs = desktop.store.saved.tabs
        const tabId = rng.pick(tabs).id
        const view = liveClient.tab(tabId)
        const op = rng.int(0, 14)

        if (op <= 2) {
          const text = `msg-${step}-${msgNum++}`
          const followUp = view.busy ? rng.pick(["steer", "queue"] as const) : undefined
          trace.push(`send(${tabId},${text}${followUp ? `,${followUp}` : ""})`)
          await ask({ type: "session.send", tabId, text, ...(followUp ? { followUp } : {}) })
        } else if (op === 3 && view.busy) {
          const active = activeForTab(tabId)
          trace.push(`stream(${tabId})`)
          active?.streamDelta(`chunk-${step} `)
        } else if (op === 4 && view.busy) {
          const active = activeForTab(tabId)
          trace.push(`tool(${tabId})`)
          active?.emitTool(`Tool${step}`)
        } else if (op === 5 && view.busy) {
          const text = `steer-${step}-${msgNum++}`
          trace.push(`steer(${tabId},${text})`)
          await ask({ type: "session.send", tabId, text, followUp: "steer" })
        } else if (op === 6 && view.busy) {
          const active = activeForTab(tabId)
          trace.push(`finish(${tabId})`)
          active?.finishTurn()
          await Bun.sleep(0)
        } else if (op === 7 && view.busy) {
          trace.push(`interrupt(${tabId})`)
          await ask({ type: "session.interrupt", tabId })
        } else if (op === 8 && view.busy) {
          const active = activeForTab(tabId)
          active?.holdNextInterrupt()
          if (rng.bool(0.5)) active?.forceNextUnsent()
          trace.push(`forceStop(${tabId})`)
          await ask({ type: "session.interrupt", tabId })
          await ask({ type: "session.forceStop", tabId })
        } else if (op === 9 && !view.busy && desktop.store.thread(tabId).sessionId) {
          const title = `Title ${step}`
          trace.push(`rename(${tabId})`)
          await ask({ type: "thread.rename", tabId, title })
        } else if (op === 10 && !view.busy && desktop.store.thread(tabId).sessionId) {
          const users = view.items.filter((i): i is Extract<ThreadItem, { type: "user" }> => i.type === "user" && !i.steered && !i.selfStarted)
          if (users.length >= 2) {
            const victim = rng.pick(users.slice(1))
            trace.push(`rewind(${tabId},${victim.text})`)
            await ask({ type: "thread.rewind", tabId, messageId: victim.id, restoreFiles: false })
            let set = expectedRewoundGone.get(tabId)
            if (!set) {
              set = new Set()
              expectedRewoundGone.set(tabId, set)
            }
            set.add(victim.text)
          }
        } else if (op === 11 && !view.busy && desktop.store.thread(tabId).sessionId) {
          trace.push(`fork(${tabId})`)
          await ask({ type: "thread.fork", tabId })
        } else if (op === 12) {
          const nextActive = rng.pick(tabs).id
          trace.push(`switch(${nextActive})`)
          await ask({ type: "tabs.save", tabs, active: nextActive })
        } else if (op === 13 && step % 8 === 0) {
          trace.push(`clear(${tabId})`)
          await ask({ type: "thread.clear", tabId })
          expectedRewoundGone.delete(tabId)
        } else if (op === 14) {
          trace.push("restart")
          const snapshotBefore = tabs.map((t) => ({
            id: t.id,
            title: t.title,
            sessionId: desktop.store.thread(t.id).sessionId,
            busy: liveClient.tab(t.id).busy,
            items: stripTransient(liveClient.tab(t.id).items),
          }))
          shutdown()
          await boot()
          for (const prev of snapshotBefore) {
            const restartedThread = desktop.store.thread(prev.id)
            expect(desktop.store.tab(prev.id).title).toBe(prev.title)
            expect(restartedThread.sessionId).toBe(prev.sessionId)
            if (!prev.busy && prev.sessionId) {
              expect(stripTransient(liveClient.tab(prev.id).items)).toEqual(prev.items)
            }
          }
        }

        await assertAllInvariants(`step=${step}`)
      }

      // A turn that ends sends the next queued message, which is not busy yet while it goes out.
      await until(() => {
        const ids = desktop.store.saved.tabs.map((tab) => tab.id)
        for (const id of ids) activeForTab(id)?.finishTurn()
        return ids.every((id) => !desktop.sessions.working(id) && !desktop.store.nextQueued(id))
      })
      for (const tab of desktop.store.saved.tabs) {
        const view = liveClient.tab(tab.id)
        expect(view.busy).toBe(false)
        expect(view.items.some((i) => (i.type === "permission" && !i.answered) || i.type === "question")).toBe(false)
      }
      await assertAllInvariants("end")
    } finally {
      shutdown()
    }
  }
}, 20_000)
