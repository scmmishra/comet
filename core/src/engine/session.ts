import type { ImageAttachment, PermissionAnswer, QueuedMessage, RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { DriverSession, DriverSessionConfig, Emit, Rewound, SessionMirror } from "./driver"

const MAX_TRACKED_CLIENT_IDS = 256

export const sanitizeText = (text: string): string => (text.isWellFormed() ? text : text.toWellFormed())

export function sanitizeEvent(event: ThreadEvent): ThreadEvent {
  if (event.kind === "text.delta") {
    const delta = sanitizeText(event.delta)
    return delta === event.delta ? event : { ...event, delta }
  }
  if (event.kind === "thought.delta") {
    const delta = sanitizeText(event.delta), label = event.label === undefined ? undefined : sanitizeText(event.label)
    return delta === event.delta && label === event.label ? event : { ...event, delta, ...(label !== undefined ? { label } : {}) }
  }
  if (event.kind === "subagent.items") {
    const items = event.items.map(sanitizeItem)
    return items.every((next, i) => next === event.items[i]) ? event : { ...event, items }
  }
  if (event.kind !== "item") return event
  const item = sanitizeItem(event.item)
  return item === event.item ? event : { ...event, item }
}

function sanitizeItem(item: ThreadItem): ThreadItem {
  switch (item.type) {
    case "user":
    case "text":
    case "notice": {
      const text = sanitizeText(item.text)
      return text === item.text ? item : { ...item, text }
    }
    case "thinking": {
      const text = item.text === undefined ? undefined : sanitizeText(item.text), label = sanitizeText(item.label)
      return text === item.text && label === item.label ? item : { ...item, ...(text !== undefined ? { text } : {}), label }
    }
    case "error": {
      const message = sanitizeText(item.message)
      return message === item.message ? item : { ...item, message }
    }
    case "tool": {
      const label = sanitizeText(item.label), summary = sanitizeText(item.summary)
      const output = item.result ? sanitizeText(item.result.output) : undefined
      const result = item.result && output !== item.result.output ? { ...item.result, output: output! } : item.result
      return label === item.label && summary === item.summary && result === item.result ? item : { ...item, label, summary, ...(result ? { result } : {}) }
    }
    default: return item
  }
}

export class SessionRunner implements DriverSession {
  private readonly inner: DriverSession
  private closing = false
  private closed = false
  private pendingClientId?: string
  private readonly clientIdsByItemId = new Map<string, string>()

  steer?: (text: string, images?: readonly ImageAttachment[], clientId?: string) => void
  stopTasks?: (ids: readonly string[]) => Promise<void>
  callerOf?: NonNullable<DriverSession["callerOf"]>
  rewind?: (messageId: string) => Promise<Rewound>
  restoreFiles?: (messageId: string) => Promise<void>
  owedTurn?: () => Promise<void> | undefined

  constructor(openInner: (emit: Emit, config: DriverSessionConfig) => DriverSession, emit: Emit, config: DriverSessionConfig, private readonly mirror?: SessionMirror) {
    const active = () => !this.closing && !this.closed
    const guard = <A extends unknown[]>(fn: ((...args: A) => void) | undefined, allowClosing = false) =>
      fn ? (...args: A) => { if (allowClosing ? !this.closed : active()) fn(...args) } : undefined

    const guardedEmit: Emit = (event) => {
      if (this.closed || (this.closing && event.kind !== "items.remove")) return
      let clean = sanitizeEvent(event)
      // Drivers emit the user item synchronously on send/steer and reuse its id on re-emits, so stamp here once.
      if (clean.kind === "item" && clean.item.type === "user" && !clean.item.selfStarted && !clean.item.task) {
        const known = this.clientIdsByItemId.get(clean.item.id)
        const clientId = clean.item.clientId ?? known ?? this.pendingClientId
        if (clientId) {
          if (known === undefined && clientId === this.pendingClientId) this.pendingClientId = undefined
          this.rememberClientId(clean.item.id, clientId)
          if (clean.item.clientId !== clientId) clean = { ...clean, item: { ...clean.item, clientId } }
        }
      }
      this.mirror?.take(clean)
      emit(clean)
    }
    const { threadId: _, ...driverConfig } = config
    this.inner = openInner(guardedEmit, {
      ...driverConfig,
      onResumedAt: guard(config.onResumedAt),
      onModeChanged: guard(config.onModeChanged),
      onMoved: guard(config.onMoved),
      onExit: guard(config.onExit),
      onUnsent: config.onUnsent
        ? guard((messages: readonly QueuedMessage[]) => {
            config.onUnsent!(messages.map((m) => {
              const clientId = m.clientId ?? this.clientIdsByItemId.get(m.id)
              this.clientIdsByItemId.delete(m.id)
              return clientId ? { ...m, clientId } : m
            }))
          }, true)
        : undefined,
      onSessionId: (id) => { if (active()) { this.mirror?.bind(id); config.onSessionId(id) } },
      ...(config.onSessionLost || this.mirror ? { onSessionLost: () => { if (active()) { this.mirror?.lost(); config.onSessionLost?.() } } } : {}),
      ...(config.onRenamed || this.mirror ? { onRenamed: (title) => { if (active()) { this.mirror?.renamed(title); config.onRenamed?.(title) } } } : {}),
    })

    if (this.inner.steer) this.steer = (text, images, clientId) => { if (active()) this.withClientId(clientId, () => this.inner.steer!(text, images, clientId)) }
    if (this.inner.stopTasks) this.stopTasks = (ids) => this.inner.stopTasks!(ids)
    if (this.inner.callerOf) this.callerOf = (meta) => this.inner.callerOf!(meta)
    if (this.inner.rewind) this.rewind = (id) => this.inner.rewind!(id)
    if (this.inner.restoreFiles) this.restoreFiles = (id) => this.inner.restoreFiles!(id)
    if (this.inner.owedTurn) this.owedTurn = () => this.inner.owedTurn!()
  }

  private rememberClientId(itemId: string, clientId: string) {
    this.clientIdsByItemId.delete(itemId)
    this.clientIdsByItemId.set(itemId, clientId)
    if (this.clientIdsByItemId.size > MAX_TRACKED_CLIENT_IDS) {
      this.clientIdsByItemId.delete(this.clientIdsByItemId.keys().next().value!)
    }
  }

  private withClientId(clientId: string | undefined, run: () => void) {
    const previous = this.pendingClientId
    this.pendingClientId = clientId
    try { run() } finally { this.pendingClientId = previous }
  }

  get busy() { return this.inner.busy }
  get refusesSteers() { return this.inner.refusesSteers }
  send(text: string, images?: readonly ImageAttachment[], clientId?: string) {
    if (!this.closing && !this.closed) this.withClientId(clientId, () => this.inner.send(text, images, clientId))
  }
  interrupt() { return this.inner.interrupt() }
  forceStop() { return this.inner.forceStop() }
  configure(settings: RunSettings) { return this.inner.configure(settings) }
  answerPermission(requestId: string, answer: PermissionAnswer) { this.inner.answerPermission(requestId, answer) }
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) { this.inner.answerQuestion(requestId, answers) }

  close() {
    // Drivers hand unread steers back synchronously inside `close()`, so `closed` is set only after.
    if (this.closing || this.closed) return
    this.closing = true
    try { this.mirror?.flush(); this.inner.close() } finally {
      this.closed = true
      this.clientIdsByItemId.clear()
      this.pendingClientId = undefined
    }
  }
}
