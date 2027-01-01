import type { PushRegistration } from "@comet/protocol"
import { AWAY_AFTER_MS, isAway, readPresence, type Presence } from "../platform/presence"
import { textStart } from "../platform/text"

export const PUSH_RELAY = "https://push.cometcode.dev/v1/push"
const TICK_MS = 5_000
const AT_MAC_POLL_MS = 30_000
const TIMEOUT_MS = 10_000
const RETRY_AFTER_MS = 30_000
const SOUND_EVERY_MS = 2 * 60_000
const TITLE_LIMIT = 100
const BODY_LIMIT = 200

export type NoticeKind = "approval" | "question" | "failed" | "finished" | "message"
export interface Notice {
  readonly id: string; readonly tabId: string; readonly kind: NoticeKind; readonly thread: string; readonly project: string
  /** What the agent wrote, on a notice of kind `message`. */
  readonly message?: string
  /** False while it has to wait. It is then not sent, but one that was sent before must not go out again once it is due. */
  readonly due: boolean
}
interface Text { readonly title: string; readonly body: string }

const WORDS: Record<NoticeKind, string> = { approval: "Approval needed", question: "Question for you", failed: "Stopped on an error", finished: "Finished", message: "From your agent" }

export const textFor = ({ kind, thread, project, message }: Notice): Text => ({ title: textStart(`${WORDS[kind]} · ${project}`, TITLE_LIMIT), body: textStart(message ?? thread, BODY_LIMIT) })

/** Base64 of the nonce, the ciphertext and the tag, which CryptoKit's `AES.GCM.SealedBox(combined:)` reads as it is. `tabId` is authenticated with it. */
export async function seal(key: string, tabId: string, { title, body }: Text): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12)), encoder = new TextEncoder()
  const aes = await crypto.subtle.importKey("raw", Buffer.from(key, "base64"), "AES-GCM", false, ["encrypt"])
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: encoder.encode(tabId) }, aes, encoder.encode(JSON.stringify({ title, body })))
  return Buffer.concat([nonce, Buffer.from(sealed)]).toString("base64")
}

export interface PushSource {
  readonly url: string
  readonly fetcher?: (url: string, init: RequestInit) => Promise<Response>
  readonly presence?: () => Promise<Presence | undefined>
  readonly tickMs?: number
  readonly atMacPollMs?: number
}
export interface PusherHooks extends PushSource {
  readonly notices: () => readonly Notice[]
  readonly devices: () => readonly { readonly id: string; readonly push?: PushRegistration | undefined }[]
  readonly dropPush: (deviceId: string) => void
  /** Called after each tick, since the hold on the Mac's sleep may have ended. */
  readonly changed: () => void
  readonly now?: () => number
}
interface Target { readonly id: string; readonly push: PushRegistration }

const wants = ({ push }: Target, { kind }: Notice) => kind !== "finished" || push.finished
const pairKey = (device: Target, notice: Notice) => `${device.id}\0${notice.id}`

/** Compares what the user may need to hear of with what each device was told, and sends what is missing while the user is away. */
export class Pusher {
  // By device and notice: true once the device was told, else the time of the next try.
  private readonly told = new Map<string, true | number>()
  private readonly rang = new Map<string, number>()
  private sending = false
  private running = false
  private timer?: ReturnType<typeof setTimeout>
  private lastPresent?: { readonly at: number; readonly presence: Presence }
  private seenDue = new Set<string>()
  private readonly hooks: Required<PusherHooks>

  constructor(hooks: PusherHooks) { this.hooks = { fetcher: fetch, presence: readPresence, now: Date.now, tickMs: TICK_MS, atMacPollMs: AT_MAC_POLL_MS, ...hooks } }

  start() { this.running = true; this.schedule() }
  stop() { this.running = false; clearTimeout(this.timer); this.timer = undefined }
  wake() {
    if (!this.running || this.sending) return
    this.schedule()
  }

  /** Whether the end of a turn or an agent's message still has to reach a device. The Mac must not sleep before. */
  holding(): boolean { return this.targets().length > 0 && this.pairs().some(({ device, notice }) => notice.kind !== "approval" && notice.kind !== "question" && notice.due && wants(device, notice) && this.told.get(pairKey(device, notice)) !== true) }

  async tick(): Promise<void> {
    let owned = false
    let ok = false
    try {
      if (this.sending) return
      this.sending = owned = true
      try { await this.sendDue(); ok = true } finally { this.sending = false }
    } finally {
      this.hooks.changed()
      if (owned && this.running) {
        if (ok) this.schedule()
        else this.arm(RETRY_AFTER_MS)
      }
    }
  }

  private arm(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.tick().catch(() => { if (this.running) this.arm(RETRY_AFTER_MS) })
    }, ms)
    this.timer.unref?.()
  }

  private prune(notices: readonly Notice[]) {
    const open = new Set(notices.map(({ id }) => id))
    // An entry goes with its notice, not with its device. A device that registers again, or remote access turned off and on, must not hear of the same notice twice.
    for (const key of this.told.keys()) if (!open.has(key.slice(key.indexOf("\0") + 1))) this.told.delete(key)
  }

  private schedule() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.running || this.sending) return
    if (this.targets().length === 0) {
      this.lastPresent = undefined; this.seenDue.clear()
      return
    }
    const notices = this.hooks.notices()
    const pending = this.pairs(notices).filter(({ device, notice }) => wants(device, notice) && this.told.get(pairKey(device, notice)) !== true)
    if (!pending.length) { this.lastPresent = undefined; this.seenDue.clear(); return }
    const now = this.hooks.now()
    const ready = pending.filter(({ device, notice }) => {
      const told = this.told.get(pairKey(device, notice))
      return notice.due && (told === undefined || (typeof told === "number" && told <= now))
    })
    if (ready.some(({ device, notice }) => !this.seenDue.has(pairKey(device, notice)))) this.lastPresent = undefined
    let delay: number | undefined
    for (const { device, notice } of pending) {
      if (!notice.due) continue
      const told = this.told.get(pairKey(device, notice))
      let candidate: number
      if (typeof told === "number" && told > now) candidate = told - now
      else if (this.lastPresent) {
        const remaining = Math.max(0, AWAY_AFTER_MS - this.lastPresent.presence.idleMs)
        const cap = notice.kind === "approval" || notice.kind === "question" ? this.hooks.tickMs : this.hooks.atMacPollMs
        const wait = Math.min(cap, Math.max(this.hooks.tickMs, remaining))
        candidate = Math.max(0, wait - Math.max(0, now - this.lastPresent.at))
      } else candidate = 0
      if (delay === undefined || candidate < delay) delay = candidate
    }
    if (delay !== undefined) this.arm(delay)
  }

  private targets(): Target[] { return this.hooks.devices().flatMap(({ id, push }) => (push ? [{ id, push }] : [])) }
  private pairs(notices = this.hooks.notices()) {
    return this.targets().flatMap((device) => notices.map((notice) => ({ device, notice })))
  }
  private isDue(device: Target, notice: Notice) {
    const told = this.told.get(pairKey(device, notice))
    return notice.due && wants(device, notice) && told !== true && (told === undefined || told <= this.hooks.now())
  }

  private async sendDue() {
    const notices = this.targets().length || this.told.size ? this.hooks.notices() : []
    this.prune(notices)
    // The iPhones go first. An iPad then rings for a notice whose iPhone turned out to have a dead token.
    const due = this.pairs(notices).filter(({ device, notice }) => this.isDue(device, notice)).sort((a, b) => Number(b.device.push.phone) - Number(a.device.push.phone))
    if (!due.length) { this.lastPresent = undefined; this.seenDue.clear(); return }
    const presence = await this.hooks.presence()
    if (!isAway(presence)) {
      this.lastPresent = { at: this.hooks.now(), presence: presence! }
      this.seenDue = new Set(due.map(({ device, notice }) => pairKey(device, notice)))
      return
    }
    this.lastPresent = undefined; this.seenDue.clear()
    for (const { device, notice } of due) {
      // The presence check and each send take time, in which the device may be removed or the request answered.
      const current = this.pairs().find((pair) => pair.device.id === device.id && pair.device.push.token === device.push.token && pair.notice.id === notice.id)
      if (current && this.isDue(current.device, current.notice)) await this.send(current.device, current.notice)
    }
  }

  private async send(device: Target, notice: Notice) {
    const { url, fetcher, now, dropPush } = this.hooks, { id, push } = device, key = pairKey(device, notice), rang = this.rang.get(id)
    const silent = (rang !== undefined && now() - rang < SOUND_EVERY_MS) || (!push.phone && this.targets().some((other) => other.push.phone && wants(other, notice)))
    const body = JSON.stringify({ token: push.token, tabId: notice.tabId, box: await seal(push.key, notice.tabId, textFor(notice)), ...(silent ? { silent } : {}) })
    const status = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(TIMEOUT_MS) }).then((res) => res.status, () => undefined)
    this.told.set(key, status === 200 || status === 400 || now() + RETRY_AFTER_MS)
    if (status === 200 && !silent) this.rang.set(id, now())
    if (status === 400) console.error("Comet's push relay refused a notification with status 400.")
    // The device may have sent a new token meanwhile.
    if (status === 410 && this.targets().some((saved) => saved.id === id && saved.push.token === push.token)) dropPush(id)
  }
}
