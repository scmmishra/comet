import type { AgentId, CoreMessage, TabInfo, ThreadEvent, ThreadItem, ThreadRow } from "@comet/protocol"
import type { Socket } from "../../src/platform/clients"
import type { DesktopClients } from "../../src/desktop/clients"
import type { Driver, DriverHost, DriverSession, Rewound, DriverSessionConfig } from "../../src/engine/driver"

interface ClientShadowTab {
  items: ThreadItem[]
  rows: ThreadRow[]
  busy: boolean
  sessionId?: string
  agent?: AgentId
  title?: string
}

export class ShadowDesktopClient {
  private readonly tabMap = new Map<string, ClientShadowTab>()
  tabs: TabInfo[] = []
  readonly socket: Socket
  readonly reply: (msg: CoreMessage) => void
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
    // The server keeps one reply per socket, and Desktop tracks each client by it.
    this.reply = this.clients.replyTo(this.socket)
  }

  tab(tabId: string): ClientShadowTab {
    let t = this.tabMap.get(tabId)
    if (!t) {
      t = { items: [], rows: [], busy: false }
      this.tabMap.set(tabId, t)
    }
    return t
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

export interface LiveFakeSession {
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

export function createInvariantAgent(id: AgentId, mirrorBacked: boolean, counter: { session: number; msg: number }) {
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
      list: async (dir) => (mirrorBacked ? (host.mirror?.list(id, dir) ?? []) : []),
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
        : {
            delete: async (_dir, threadId) => {
              host.mirror?.delete(id, threadId)
            },
          }),
    },
    close() {},
  })

  return { make, activeSessions }
}

const TRANSIENT_TYPES = new Set<ThreadItem["type"]>(["permission", "question"])
export const stripTransient = (items: readonly ThreadItem[]) => items.filter((item) => !TRANSIENT_TYPES.has(item.type))
