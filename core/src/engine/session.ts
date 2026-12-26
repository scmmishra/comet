import type { ImageAttachment, PermissionAnswer, RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { DriverSession, DriverSessionConfig, Emit, Rewound, SessionMirror } from "./driver"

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

  steer?: (text: string, images?: readonly ImageAttachment[]) => void
  stopTasks?: (ids: readonly string[]) => Promise<void>
  rewind?: (messageId: string) => Promise<Rewound>
  restoreFiles?: (messageId: string) => Promise<void>
  owedTurn?: () => Promise<void> | undefined

  constructor(openInner: (emit: Emit, config: DriverSessionConfig) => DriverSession, emit: Emit, config: DriverSessionConfig, private readonly mirror?: SessionMirror) {
    const active = () => !this.closing && !this.closed
    const guard = <A extends unknown[]>(fn: ((...args: A) => void) | undefined, allowClosing = false) =>
      fn ? (...args: A) => { if (allowClosing ? !this.closed : active()) fn(...args) } : undefined

    const guardedEmit: Emit = (event) => {
      if (this.closed || (this.closing && event.kind !== "items.remove")) return
      const clean = sanitizeEvent(event)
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
      onUnsent: guard(config.onUnsent, true),
      onSessionId: (id) => { if (active()) { this.mirror?.bind(id); config.onSessionId(id) } },
      ...(config.onSessionLost || this.mirror ? { onSessionLost: () => { if (active()) { this.mirror?.lost(); config.onSessionLost?.() } } } : {}),
      ...(config.onRenamed || this.mirror ? { onRenamed: (title) => { if (active()) { this.mirror?.renamed(title); config.onRenamed?.(title) } } } : {}),
    })

    if (this.inner.steer) this.steer = (text, images) => { if (active()) this.inner.steer!(text, images) }
    if (this.inner.stopTasks) this.stopTasks = (ids) => this.inner.stopTasks!(ids)
    if (this.inner.rewind) this.rewind = (id) => this.inner.rewind!(id)
    if (this.inner.restoreFiles) this.restoreFiles = (id) => this.inner.restoreFiles!(id)
    if (this.inner.owedTurn) this.owedTurn = () => this.inner.owedTurn!()
  }

  get busy() { return this.inner.busy }
  get refusesSteers() { return this.inner.refusesSteers }
  send(text: string, images?: readonly ImageAttachment[]) { if (!this.closing && !this.closed) this.inner.send(text, images) }
  interrupt() { return this.inner.interrupt() }
  forceStop() { return this.inner.forceStop() }
  configure(settings: RunSettings) { return this.inner.configure(settings) }
  answerPermission(requestId: string, answer: PermissionAnswer) { this.inner.answerPermission(requestId, answer) }
  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) { this.inner.answerQuestion(requestId, answers) }

  close() {
    // Drivers hand unread steers back synchronously inside `close()`, so `closed` is set only after.
    if (this.closing || this.closed) return
    this.closing = true
    try { this.mirror?.flush(); this.inner.close() } finally { this.closed = true }
  }
}
