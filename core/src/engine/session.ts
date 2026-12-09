import type { ImageAttachment, PermissionAnswer, RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { DriverSession, DriverSessionConfig, Emit, Rewound } from "./driver"

/** Replaces lone UTF-16 surrogates with U+FFFD once at driver ingress. */
export const sanitizeText = (text: string): string => (text.isWellFormed() ? text : text.toWellFormed())

/** Ensures outbound driver event strings contain well-formed UTF-16. */
export function sanitizeEvent(event: ThreadEvent): ThreadEvent {
  if (event.kind === "text.delta") {
    const delta = sanitizeText(event.delta)
    return delta === event.delta ? event : { ...event, delta }
  }
  if (event.kind !== "item") return event
  const item = sanitizeItem(event.item)
  return item === event.item ? event : { ...event, item }
}

function sanitizeItem(item: ThreadItem): ThreadItem {
  switch (item.type) {
    case "user":
    case "text": {
      const text = sanitizeText(item.text)
      return text === item.text ? item : { ...item, text }
    }
    case "thinking": {
      const text = item.text === undefined ? undefined : sanitizeText(item.text)
      const label = sanitizeText(item.label)
      return text === item.text && label === item.label ? item : { ...item, ...(text !== undefined ? { text } : {}), label }
    }
    case "error": {
      const message = sanitizeText(item.message)
      return message === item.message ? item : { ...item, message }
    }
    case "notice": {
      const text = sanitizeText(item.text)
      return text === item.text ? item : { ...item, text }
    }
    case "tool": {
      const label = sanitizeText(item.label)
      const summary = sanitizeText(item.summary)
      const output = item.result ? sanitizeText(item.result.output) : undefined
      const result = item.result && output !== item.result.output ? { ...item.result, output: output! } : item.result
      return label === item.label && summary === item.summary && result === item.result ? item : { ...item, label, summary, ...(result ? { result } : {}) }
    }
    default:
      return item
  }
}

/**
 * Engine session boundary wrapping each raw `DriverSession`.
 * Sanitizes driver text at ingress, suppresses post-close emissions/callbacks cleanly (preserving synchronous
 * `onUnsent` steer rollback during `close()`), and enforces idempotent `close()`.
 */
export class SessionRunner implements DriverSession {
  private readonly inner: DriverSession
  private closing = false
  private closed = false

  steer?: (text: string, images?: readonly ImageAttachment[]) => void
  stopTasks?: (ids: readonly string[]) => Promise<void>
  rewind?: (messageId: string) => Promise<Rewound>
  restoreFiles?: (messageId: string) => Promise<void>
  owedTurn?: () => Promise<void> | undefined

  constructor(
    openInner: (emit: Emit, config: DriverSessionConfig) => DriverSession,
    emit: Emit,
    config: DriverSessionConfig,
  ) {
    const active = () => !this.closing && !this.closed
    const guardedEmit: Emit = (event) => {
      if (active()) emit(sanitizeEvent(event))
    }
    const guardedConfig: DriverSessionConfig = {
      ...config,
      ...(config.onResumedAt ? { onResumedAt: () => void (active() && config.onResumedAt!()) } : {}),
      onSessionId: (id) => void (active() && config.onSessionId(id)),
      ...(config.onSessionLost ? { onSessionLost: () => void (active() && config.onSessionLost!()) } : {}),
      ...(config.onRenamed ? { onRenamed: (title) => void (active() && config.onRenamed!(title)) } : {}),
      ...(config.onModeChanged ? { onModeChanged: (mode) => void (active() && config.onModeChanged!(mode)) } : {}),
      ...(config.onMoved ? { onMoved: (dir) => void (active() && config.onMoved!(dir)) } : {}),
      // Drivers hand unread steers back synchronously inside `close()`; allow while `!closed`, drop late async calls after.
      ...(config.onUnsent ? { onUnsent: (messages) => void (!this.closed && config.onUnsent!(messages)) } : {}),
    }

    this.inner = openInner(guardedEmit, guardedConfig)

    if (this.inner.steer) {
      this.steer = (text, images) => {
        if (!this.closing && !this.closed) this.inner.steer!(text, images)
      }
    }
    if (this.inner.stopTasks) this.stopTasks = (ids) => this.inner.stopTasks!(ids)
    if (this.inner.rewind) this.rewind = (messageId) => this.inner.rewind!(messageId)
    if (this.inner.restoreFiles) this.restoreFiles = (messageId) => this.inner.restoreFiles!(messageId)
    if (this.inner.owedTurn) this.owedTurn = () => this.inner.owedTurn!()
  }

  get busy(): boolean {
    return this.inner.busy
  }

  get refusesSteers(): boolean | undefined {
    return this.inner.refusesSteers
  }

  send(text: string, images?: readonly ImageAttachment[]) {
    if (!this.closing && !this.closed) this.inner.send(text, images)
  }

  interrupt(): Promise<void> {
    return this.inner.interrupt()
  }

  forceStop(): boolean {
    return this.inner.forceStop()
  }

  configure(settings: RunSettings): Promise<void> {
    return this.inner.configure(settings)
  }

  answerPermission(requestId: string, answer: PermissionAnswer) {
    this.inner.answerPermission(requestId, answer)
  }

  answerQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined) {
    this.inner.answerQuestion(requestId, answers)
  }

  close() {
    if (this.closing || this.closed) return
    this.closing = true
    try {
      this.inner.close()
    } finally {
      this.closed = true
    }
  }
}
