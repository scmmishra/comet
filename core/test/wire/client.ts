import { expect } from "bun:test"
import {
  DEFLATED_JSON,
  decodeDeflatedFrame,
  decodePtyFrame,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_FEATURES,
  PROTOCOL_VERSION,
  type AgentId,
  type AgentInfo,
  type AgentPatch,
  type ClientMessage,
  type CometSettings,
  type CoreMessage,
  type DevicesState,
  type EarlierSubagent,
  type McpServer,
  type QueuedMessage,
  type Subagent,
  type TabInfo,
  type ThreadEvent,
  type Welcome,
  type ThreadItem,
  type ThreadRow,
} from "@comet/protocol"
import { snapshotFeature, snapshotText } from "./screen"

export interface TabView {
  items: ThreadItem[]
  rows: ThreadRow[]
  busy: boolean
  sessionId?: string
  agent?: AgentId
  title?: string
  model?: string
  rowPatches: number
  sessionUpdates: Extract<CoreMessage, { type: "thread.session" }>[]
  subagents: Map<string, Subagent>
  earlier: readonly EarlierSubagent[]
  queue: QueuedMessage[]
  queueHeld: boolean
}

export class ReferenceWireClient {
  private readonly ws: WebSocket
  private readonly decoder = new TextDecoder()
  private readonly waiters: (() => void)[] = []
  private readonly deferred: (() => void)[] = []
  private flushScheduled = false
  private readonly pendingRequests = new Map<string, { resolve: (msg: CoreMessage) => void; reject: (err: Error) => void }>()
  private reqSeq = 1
  closed = false
  closeCode?: number
  welcome?: Extract<Welcome, { ok: true }>
  coreStatus?: Extract<CoreMessage, { type: "core.status" }>

  readonly received: CoreMessage[] = []
  /** The types of the messages that came as deflated frames, in order. */
  readonly deflated: CoreMessage["type"][] = []
  settings?: CometSettings
  devicesState?: DevicesState
  tabs: TabInfo[] = []
  activeTabId?: string
  recent: string[] = []
  readonly agents = new Map<AgentId, AgentInfo>()
  readonly tabViews = new Map<string, TabView>()
  readonly forked: Extract<CoreMessage, { type: "thread.forked" }>[] = []
  readonly rewound: Extract<CoreMessage, { type: "thread.rewound" }>[] = []
  readonly fileShows: Extract<CoreMessage, { type: "file.show" }>[] = []
  readonly reviewShows: Extract<CoreMessage, { type: "review.show" }>[] = []
  readonly errors: Extract<CoreMessage, { type: "error" }>[] = []
  readonly notices: Extract<CoreMessage, { type: "notice" }>[] = []
  readonly mcpUpdates: { readonly project: string; readonly agent: AgentId; readonly servers: readonly McpServer[] | null }[] = []
  readonly ptyOutput = new Map<string, string>()
  private readonly sizes = new Map<string, { readonly cols: number; readonly rows: number }>()
  private readsSnapshots = false

  private constructor(ws: WebSocket) {
    this.ws = ws
    this.ws.binaryType = "arraybuffer"
    this.ws.onmessage = ({ data }) => {
      if (typeof data !== "string") {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data as ArrayBufferLike)
        if (bytes[0] === DEFLATED_JSON) {
          const { size, data } = decodeDeflatedFrame(bytes), json = Bun.inflateSync(new Uint8Array(data))
          expect(json.byteLength).toBe(size)
          const message = JSON.parse(new TextDecoder().decode(json)) as CoreMessage
          this.deflated.push(message.type)
          return this.take(message)
        }
        const frame = decodePtyFrame(bytes)
        if (frame.type === "terminal.output") {
          const prev = this.ptyOutput.get(frame.id) ?? ""
          this.ptyOutput.set(frame.id, prev + this.decoder.decode(frame.data, { stream: true }))
        }
        // A replay holds everything the terminal shows, so it takes the place of what came before it.
        if (frame.type === "terminal.replay" && !this.readsSnapshots) this.ptyOutput.set(frame.id, this.decoder.decode(frame.data))
        else if (frame.type === "terminal.replay") {
          const text = snapshotText(frame.data, this.sizes.get(frame.id) ?? { cols: 80, rows: 24 })
          if (text === undefined) throw new Error(`The core sent a snapshot of ${frame.id} that does not decode.`)
          this.ptyOutput.set(frame.id, text)
        }
        this.notify()
        return
      }
      this.take(JSON.parse(data) as CoreMessage)
    }
    this.ws.onclose = ({ code }) => {
      this.closed = true
      this.closeCode = code
      for (const [reqId, pending] of this.pendingRequests) {
        this.defer(() => pending.reject(new Error(`WebSocket closed before ${reqId} answered`)))
      }
      this.pendingRequests.clear()
      this.notify()
    }
  }

  private take(message: CoreMessage) {
    this.received.push(message)
    this.apply(message)
    if ("reqId" in message && typeof message.reqId === "string") {
      const pending = this.pendingRequests.get(message.reqId)
      if (pending) {
        this.pendingRequests.delete(message.reqId)
        if (message.type === "error") this.defer(() => pending.reject(new Error(message.message)))
        else this.defer(() => pending.resolve(message))
      }
    }
    this.notify()
  }

  static async connect(socketPath: string, hello: Partial<Extract<ClientMessage, { type: "hello" }>> = {}): Promise<ReferenceWireClient> {
    const ws = await ReferenceWireClient.openWebSocket(`ws+unix://${socketPath}`)
    return ReferenceWireClient.attach(ws, hello)
  }

  // Attaches ReferenceWireClient to an already-open WebSocket (such as after remote bridge auth).
  static async attach(ws: WebSocket, hello: Partial<Extract<ClientMessage, { type: "hello" }>> = {}): Promise<ReferenceWireClient> {
    const client = new ReferenceWireClient(ws)
    const message = { type: "hello", protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, appVersion: "0.0.0-wire", features: [...PROTOCOL_FEATURES, snapshotFeature()], ...hello } as const
    client.readsSnapshots = message.features.includes(snapshotFeature())
    client.send(message)
    const welcome = await client.waitFor(() => client.received.find((m) => m.type === "welcome") ?? (client.closed && "closed"), 8000, "welcome")
    if (welcome === "closed") throw new Error(`WebSocket closed before welcome (code ${client.closeCode})`)
    if (!welcome.ok) {
      client.close()
      throw new Error(`Handshake refused: ${welcome.reason}`)
    }
    client.welcome = welcome
    return client
  }

  // Opens a socket and sends nothing, so a test can write its own first frames.
  static async connectRaw(socketPath: string): Promise<ReferenceWireClient> {
    return new ReferenceWireClient(await ReferenceWireClient.openWebSocket(`ws+unix://${socketPath}`))
  }

  static async openWebSocket(url: string): Promise<WebSocket> {
    const ws = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        ws.removeEventListener("open", onOpen)
        ws.removeEventListener("error", onError)
      }
      const onOpen = () => {
        cleanup()
        resolve()
      }
      const onError = () => {
        cleanup()
        reject(new Error(`Failed to connect WebSocket to ${url}`))
      }
      ws.addEventListener("open", onOpen)
      ws.addEventListener("error", onError)
    })
    return ws
  }

  sendRaw(data: string | Uint8Array) {
    this.ws.send(typeof data === "string" ? data : new Uint8Array(data))
  }

  send(message: ClientMessage) {
    if (message.type === "terminal.open" || message.type === "terminal.resize") this.sizes.set(message.id, { cols: message.cols, rows: message.rows })
    this.ws.send(JSON.stringify(message))
  }

  sendBinary(frame: Uint8Array) {
    this.ws.send(new Uint8Array(frame))
  }

  request<T extends CoreMessage = CoreMessage>(message: Record<string, unknown>, timeoutMs = 8000): Promise<T> {
    const reqId = `req-${this.reqSeq++}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(reqId)
        reject(new Error(`Timed out waiting for reply to ${String(message.type)} (${reqId})`))
      }, timeoutMs)
      this.pendingRequests.set(reqId, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg as T)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      this.send({ ...message, reqId } as ClientMessage)
    })
  }

  tab(tabId: string): TabView {
    let view = this.tabViews.get(tabId)
    if (!view) {
      view = { items: [], rows: [], busy: false, rowPatches: 0, sessionUpdates: [], subagents: new Map(), earlier: [], queue: [], queueHeld: false }
      this.tabViews.set(tabId, view)
    }
    return view
  }

  async waitFor<T>(predicate: () => T | undefined | false, timeoutMs = 8000, label = "condition"): Promise<T> {
    const immediate = predicate()
    if (immediate) return immediate
    return new Promise<T>((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(timer)
        clearInterval(poll)
        const idx = this.waiters.indexOf(check)
        if (idx >= 0) this.waiters.splice(idx, 1)
        fn()
      }
      const check = () => {
        const value = predicate()
        if (value) done(() => this.defer(() => resolve(value)))
      }
      const poll = setInterval(check, Math.min(timeoutMs, 100))
      const timer = setTimeout(() => {
        done(() => {
          const value = predicate()
          if (value) return resolve(value)
          const recentErrors = this.errors.map((e) => e.message).join("; ")
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for ${label} (closed=${this.closed} code=${this.closeCode}${recentErrors ? `, errors: ${recentErrors}` : ""})`,
            ),
          )
        })
      }, timeoutMs)
      this.waiters.push(check)
    })
  }

  assertConsistent(tabId: string) {
    const view = this.tab(tabId)
    const ids = view.items.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    const idSet = new Set(ids)
    for (const row of view.rows) {
      if (row.type === "item") expect(idSet.has(row.id)).toBe(true)
      else if (row.type === "group") {
        for (const stepId of row.steps) expect(idSet.has(stepId)).toBe(true)
      } else if (row.type === "fold") {
        for (const inner of row.rows) {
          if (inner.type === "item") expect(idSet.has(inner.id)).toBe(true)
          else for (const stepId of inner.steps) expect(idSet.has(stepId)).toBe(true)
        }
      }
    }
    for (const item of view.items) {
      if (item.type === "text" || item.type === "user" || item.type === "notice") {
        expect(item.text.isWellFormed()).toBe(true)
      } else if (item.type === "thinking") {
        expect(item.label.isWellFormed()).toBe(true)
        if (item.text !== undefined) expect(item.text.isWellFormed()).toBe(true)
      }
    }
  }

  close() {
    this.ws.close()
  }

  async greeted(timeoutMs = 8_000): Promise<void> {
    await this.waitFor(
      () => this.settings !== undefined && this.received.some((m) => m.type === "tabs") && this.received.some((m) => m.type === "agents"),
      timeoutMs,
      "initial greet (settings, tabs, agents)",
    )
  }

  async runTurn(tabId: string, text: string, timeoutMs = 60_000): Promise<readonly Extract<ThreadItem, { type: "text" }>[]> {
    const cursor = this.received.length
    this.send({ type: "session.send", tabId, text })
    const done = await this.waitFor(() => {
      if (this.closed) return "closed"
      let sawStart = false, finished = false
      for (const msg of this.received.slice(cursor)) {
        if (msg.type !== "session.event" || msg.tabId !== tabId) continue
        if (msg.event.kind === "status") {
          if (msg.event.busy) sawStart = true
          else if (sawStart) finished = true
        } else if (msg.event.kind === "item") {
          const t = msg.event.item.type
          if (t === "result" || t === "error" || (t === "notice" && msg.event.item.stopsTurn)) { sawStart = true; finished = true }
        }
      }
      return finished && !this.tab(tabId).busy ? "done" : undefined
    }, timeoutMs, "turn completion")
    if (done === "closed") return []
    const items = this.tab(tabId).items
    const userMsg = this.received.slice(cursor).find(
      (m): m is Extract<CoreMessage, { type: "session.event" }> => m.type === "session.event" && m.tabId === tabId && m.event.kind === "item" && m.event.item.type === "user",
    )
    const userId = userMsg?.event.kind === "item" ? userMsg.event.item.id : undefined
    const startIdx = userId ? items.findIndex((i) => i.id === userId) : -1
    return (startIdx >= 0 ? items.slice(startIdx + 1) : items).filter((i): i is Extract<ThreadItem, { type: "text" }> => i.type === "text")
  }

  // Bun's WebSocket client drains microtasks between frames inside its receive loop while still holding a slice into its read buffer;
  // settling promises in a macrotask keeps bun:test's expect().rejects from re-entering the event loop and overwriting trailing frames.
  private defer(fn: () => void) {
    this.deferred.push(fn)
    if (this.flushScheduled) return
    this.flushScheduled = true
    setImmediate(() => {
      this.flushScheduled = false
      for (const cb of this.deferred.splice(0)) cb()
    })
  }

  private notify() {
    for (const check of [...this.waiters]) check()
  }

  private apply(message: CoreMessage) {
    switch (message.type) {
      case "settings":
        this.settings = message.settings
        break
      case "devices.state":
        this.devicesState = message.state
        break
      case "tabs":
        this.tabs = [...message.tabs]
        this.activeTabId = message.active
        for (const tab of message.tabs) {
          const view = this.tab(tab.id)
          view.title = tab.title
          view.agent = tab.agent
        }
        break
      case "tab.title":
        this.tab(message.tabId).title = message.title
        this.tabs = this.tabs.map((tab) => (tab.id === message.tabId ? { ...tab, title: message.title } : tab))
        break
      case "tab.moved":
        this.tabs = this.tabs.map((tab) => (tab.id === message.tabId ? { ...tab, project: message.project } : tab))
        break
      case "tab.mode":
        this.tabs = this.tabs.map((tab) => (tab.id === message.tabId ? { ...tab, permissionMode: message.permissionMode } : tab))
        break
      case "tab.reopened":
        this.tabs.splice(message.index, 0, message.tab)
        break
      case "recent":
        this.recent = [...message.projects]
        break
      case "agents":
        this.agents.clear()
        for (const agent of message.agents) this.agents.set(agent.id, agent)
        break
      case "agent.patch":
        this.applyAgentPatch(message)
        break
      case "thread.session": {
        const view = this.tab(message.tabId)
        view.sessionId = message.sessionId
        view.agent = message.agent
        view.sessionUpdates.push(message)
        break
      }
      case "thread.forked":
        this.forked.push(message)
        break
      case "thread.rewound":
        this.rewound.push(message)
        break
      case "session.history": {
        const view = this.tab(message.tabId)
        view.items = [...message.items]
        view.rows = message.rows ? [...message.rows] : view.rows
        view.busy = false
        view.subagents.clear()
        view.earlier = []
        break
      }
      case "session.older": {
        const view = this.tab(message.tabId), held = new Set(view.items.map((i) => i.id))
        view.items = [...message.items.filter((i) => !held.has(i.id)), ...view.items]
        break
      }
      case "session.rows":
        this.tab(message.tabId).rows = [...message.rows]
        break
      case "session.rows.patch": {
        const view = this.tab(message.tabId)
        view.rows = [...view.rows.slice(0, message.from), ...message.rows]
        view.rowPatches += 1
        break
      }
      case "session.event":
        this.applyEvent(message.tabId, message.event)
        break
      case "file.show":
        this.fileShows.push(message)
        break
      case "review.show":
        this.reviewShows.push(message)
        break
      case "mcp":
        this.mcpUpdates.push({ project: message.project, agent: message.agent, servers: message.servers })
        break
      case "queue": {
        const view = this.tab(message.tabId)
        view.queue = [...message.messages]
        view.queueHeld = message.held
        break
      }
      case "core.status":
        this.coreStatus = message
        break
      case "error":
        this.errors.push(message)
        break
      case "notice":
        this.notices.push(message)
        break
    }
  }

  private applyAgentPatch(patch: AgentPatch) {
    const existing = this.agents.get(patch.id)
    if (!existing) return
    const next: Record<string, unknown> = { ...existing }
    for (const [key, value] of Object.entries(patch)) {
      if (key === "id") continue
      if (value === null) delete next[key]
      else if (value !== undefined) next[key] = value
    }
    this.agents.set(patch.id, next as unknown as AgentInfo)
  }

  private applyEvent(tabId: string, event: ThreadEvent) {
    const view = this.tab(tabId)
    switch (event.kind) {
      case "item": {
        const idx = view.items.findIndex((item) => item.id === event.item.id)
        if (idx >= 0) view.items[idx] = event.item
        else view.items.push(event.item)
        break
      }
      case "text.delta": {
        const idx = view.items.findIndex((item) => item.id === event.id)
        const existing = idx >= 0 ? view.items[idx] : undefined
        if (existing?.type === "text") {
          view.items[idx] = { ...existing, text: existing.text + event.delta }
        }
        break
      }
      case "thought.delta": {
        const idx = view.items.findIndex((item) => item.id === event.id)
        const existing = idx >= 0 ? view.items[idx] : undefined
        if (existing?.type === "thinking") {
          view.items[idx] = {
            ...existing,
            text: (existing.text ?? "") + event.delta,
            ...(event.label !== undefined ? { label: event.label } : {}),
          }
        }
        break
      }
      case "items.remove": {
        const ids = new Set(event.ids)
        view.items = view.items.filter((item) => !ids.has(item.id))
        break
      }
      case "status":
        view.busy = event.busy
        break
      case "init":
        view.model = event.model
        break
      case "subagent":
        view.subagents.set(event.subagent.id, event.subagent)
        break
      case "subagent.meta": {
        const existing = view.subagents.get(event.subagent.id)
        view.subagents.set(event.subagent.id, { ...event.subagent, items: existing?.items ?? [] })
        break
      }
      case "subagent.items": {
        const existing = view.subagents.get(event.id)
        if (existing) {
          const items = [...existing.items]
          for (const item of event.items) {
            const idx = items.findIndex((entry) => entry.id === item.id)
            if (idx >= 0) items[idx] = item
            else items.push(item)
          }
          view.subagents.set(event.id, {
            ...existing,
            items,
            ...(event.toolUses !== undefined ? { toolUses: event.toolUses } : {}),
          })
        }
        break
      }
      case "subagents.drop":
        for (const id of event.ids) view.subagents.delete(id)
        break
      case "subagents.earlier":
        view.earlier = event.subagents
        break
      case "subagent.items.remove": {
        const existing = view.subagents.get(event.id)
        if (existing) {
          const ids = new Set(event.ids)
          view.subagents.set(event.id, { ...existing, items: existing.items.filter((item) => !ids.has(item.id)) })
        }
        break
      }
    }
  }
}
