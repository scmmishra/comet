import { IDLE_CLOSE_MS } from "../../engine/driver"
import { withTimeout } from "../../platform/abort"
import { JsonRpc, METHOD_NOT_FOUND, RpcError, type LateSettlement, type RequestId, type Transport } from "../../platform/json-rpc"
import { explainEnd, run } from "../../platform/process"
import { codexBinary, codexPath, CodexMissing } from "./runtime"

export type Launch = (() => Transport) & { readonly binary?: () => string | undefined }
export type ThreadParams = { readonly threadId?: string; readonly conversationId?: string } & Record<string, unknown>
export interface ThreadOwner { notify(method: string, params: ThreadParams): void; request(method: string, params: ThreadParams, id: RequestId): Promise<unknown> | undefined; lost(error: Error): void }
export class RequestTimeoutError extends Error {}
export interface RequestOptions<T = unknown> { readonly owner?: ThreadOwner; readonly onLate?: (settlement: LateSettlement<T>) => void; /** Gives up on a request Comet can do without, and never closes Codex for it. */ readonly withinMs?: number; readonly keepAlive?: boolean }

const IGNORED = ["turn/diff/updated", "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/reasoning/textDelta", "item/plan/delta"]
const DEADLINE_METHODS = new Set(["thread/start", "thread/resume", "turn/start", "config/read"])
const INITIALIZE_TIMEOUT_MS = 30_000, REQUEST_TIMEOUT_MS = 2 * 60_000, CLOSE_TIMEOUT_MS = 10_000
export const INVALID_REQUEST = -32600

export const launchCodex: Launch = Object.assign(() => {
  const path = codexPath()
  if (!path) throw new CodexMissing()
  return explainEnd(run([path, "app-server", "-c", "thread_unload_delay_secs=0"]), "Codex")
}, { binary: codexBinary })

type Listener = (params: never) => void
interface Connection { readonly rpc: JsonRpc; readonly version?: string; readonly ended: Promise<never>; readonly binary?: string }
interface Closing { readonly resolver: PromiseWithResolvers<void>; timer?: ReturnType<typeof setTimeout>; idleClose?: boolean }

export class AppServer {
  private connection?: Promise<Connection>; private rpc?: JsonRpc; private busy = 0; private renewing?: Promise<void>
  private idleTimer?: ReturnType<typeof setTimeout>; private idleSince?: number; private checkingIdle = false
  private disposed = false; private hasActivity = false; private activity = 0
  private readonly owners = new Map<string, ThreadOwner>(); private readonly listeners = new Map<string, Set<Listener>>(); private readonly closings = new Map<string, Closing>()
  constructor(private readonly launch: Launch, private readonly coreVersion = "0.0.0", private readonly idleMs = IDLE_CLOSE_MS) {}

  get running() { return this.rpc !== undefined }
  close() { this.disposed = true; this.cancelIdle(true); this.rpc?.close() }
  closeIfUnused() {
    if (!this.rpc || !this.idle() || this.checkingIdle || this.renewing) return
    if (!this.hasActivity) {
      this.rpc.close(new Error("Codex was idle, so Comet stopped it. The next request starts it again."))
      return
    }
    void this.closeIfIdle(this.rpc, true)
  }
  async version() { await this.renew(); return (await this.connect()).version }
  whileRunning<T>(work: () => Promise<T>) { return this.using(async () => Promise.race([work(), (await this.connect()).ended])) }

  request<T>(method: string, params?: unknown, options?: RequestOptions<T>): Promise<T> {
    return this.using(async () => {
      const { rpc } = await this.connect(), withinMs = options?.withinMs
      if (!withinMs && !DEADLINE_METHODS.has(method)) return rpc.request<T>(method, params)
      const abort = new AbortController()
      const asked = rpc.request<T>(method, params, { signal: abort.signal, ...(options?.onLate ? { onLate: options.onLate } : {}) })
      return withTimeout(asked, withinMs ?? REQUEST_TIMEOUT_MS, () => {
        // Close the app-server only if nothing else uses it; otherwise fail only this request so other tabs keep running.
        if (!withinMs && this.soleUser(options?.owner)) {
          const err = new Error(`Codex did not answer ${method} in ${REQUEST_TIMEOUT_MS / 60_000} minutes, so Comet stopped it. The next request starts it again.`)
          rpc.close(err)
          return err
        }
        const err = new RequestTimeoutError(`Codex did not answer ${method} in ${withinMs ? `${withinMs / 1000} seconds` : `${REQUEST_TIMEOUT_MS / 60_000} minutes`}.`)
        abort.abort(err)
        return err
      })
    }, options?.keepAlive ?? true)
  }
  async paginate<T>(method: string, params: Record<string, unknown> = {}, visit?: (page: { data: readonly T[]; nextCursor?: string | null }) => boolean | void): Promise<T[]> {
    const items: T[] = []
    let cursor: string | null | undefined
    do {
      const page = await this.request<{ data: readonly T[]; nextCursor?: string | null }>(method, cursor ? { ...params, cursor } : params)
      if (visit) { if (visit(page)) return items } else items.push(...page.data)
      cursor = page.nextCursor
    } while (cursor)
    return items
  }
  async reopen<T>(method: "thread/resume" | "thread/fork", params: { readonly threadId: string } & Record<string, unknown>, options?: RequestOptions<T>): Promise<T> {
    const { threadId } = params
    if (method === "thread/resume") await this.closed(threadId)
    try { return await this.request<T>(method, params, options) } catch (error) {
      if (archived(error, threadId)) await this.request("thread/unarchive", { threadId })
      else if (method === "thread/resume" && stillClosing(error, threadId)) await this.closed(threadId, true)
      else throw error
      return this.request<T>(method, params, options)
    }
  }
  async unsubscribe(threadId: string, options?: { readonly keepAlive?: boolean }): Promise<void> {
    const keepAlive = options?.keepAlive ?? true
    if (keepAlive) { this.hasActivity = true; this.activity++ }
    const pending = this.closings.get(threadId), closing: Closing = pending ?? { resolver: Promise.withResolvers<void>() }
    if (!keepAlive) closing.idleClose = true
    this.closings.set(threadId, closing)
    const status = await this.request<{ status: string }>("thread/unsubscribe", { threadId }, { keepAlive }).then((r) => r.status, () => undefined)
    const after = () => { if (closing.idleClose) this.closeIfUnused(); else this.scheduleIdle() }
    if (status === undefined || status === "notLoaded" || (status === "notSubscribed" && !pending)) {
      this.forgetClosing(threadId, closing)
      after()
      return
    }
    if (this.closings.get(threadId) === closing && closing.timer === undefined) {
      // Bound closing waits in case Codex never sends thread/closed.
      closing.timer = setTimeout(() => {
        this.forgetClosing(threadId, closing)
        after()
      }, CLOSE_TIMEOUT_MS)
      closing.timer.unref?.()
    }
  }
  isOwned(threadId: string) { return this.owners.has(threadId) }
  own(threadId: string, owner: ThreadOwner) {
    this.hasActivity = true; this.activity++
    this.owners.set(threadId, owner)
    this.cancelIdle(true)
    return () => {
      if (this.owners.get(threadId) !== owner) return false
      this.owners.delete(threadId)
      this.scheduleIdle()
      return true
    }
  }
  on<T>(method: string, listener: (params: T) => void) {
    const set = this.listeners.get(method) ?? new Set()
    set.add(listener as Listener); this.listeners.set(method, set)
    return () => set.delete(listener as Listener)
  }

  private soleUser = (owner?: ThreadOwner) => this.busy === 1 && [...this.owners.values()].every((current) => current === owner)
  private idle = () => this.busy === 0 && this.owners.size === 0 && this.closings.size === 0
  private connect = () => {
    if (this.disposed) return Promise.reject(new Error("The connection was closed."))
    return (this.connection ??= this.open().catch((error) => { this.connection = undefined; throw error }))
  }
  private forgetClosing(threadId: string, closing: Closing) {
    if (closing.timer !== undefined) clearTimeout(closing.timer)
    closing.timer = undefined
    closing.resolver.resolve()
    if (this.closings.get(threadId) === closing) this.closings.delete(threadId)
  }
  private cancelIdle(resetClock = false) {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    if (resetClock) this.idleSince = undefined
  }
  private scheduleIdle() {
    if (this.disposed || !this.rpc || !this.idle() || this.checkingIdle || this.renewing || this.idleTimer !== undefined) return
    this.idleSince ??= Date.now()
    const waitMs = Math.max(0, this.idleMs - (Date.now() - this.idleSince))
    const rpc = this.rpc
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      void this.closeIfIdle(rpc)
    }, waitMs)
    this.idleTimer.unref?.()
  }
  private async closeIfIdle(rpc: JsonRpc, immediate = false) {
    if (this.rpc !== rpc || !this.idle() || this.checkingIdle || this.renewing) return
    this.checkingIdle = true
    const startedIdleSince = this.idleSince, startedActivity = this.activity
    try {
      const abort = new AbortController()
      const loaded = await withTimeout(
        rpc.request<{ data: readonly string[] }>("thread/loaded/list", {}, { signal: abort.signal }),
        5_000,
        () => { const err = new Error(); abort.abort(err); return err },
      ).catch(() => undefined)
      if (this.rpc !== rpc || !this.idle() || this.activity !== startedActivity) return
      if (!immediate && (this.idleSince !== startedIdleSince || (this.idleSince !== undefined && Date.now() - this.idleSince < this.idleMs))) return
      if (loaded?.data.length) {
        this.idleSince = Date.now()
        return
      }
      rpc.close(new Error("Codex was idle, so Comet stopped it. The next request starts it again."))
    } finally {
      this.checkingIdle = false
      if (this.rpc === rpc && this.idle()) this.scheduleIdle()
    }
  }
  private using<T>(work: () => Promise<T>, keepAlive = true): Promise<T> {
    if (keepAlive) { this.hasActivity = true; this.activity++; this.cancelIdle(true) }
    const runWork = async () => {
      this.busy++
      if (keepAlive) { this.hasActivity = true; this.activity++; this.cancelIdle(true) }
      try { return await work() } finally {
        this.busy--
        if (keepAlive) this.idleSince = Date.now()
        this.scheduleIdle()
      }
    }
    const renewing = this.renew()
    return renewing ? renewing.then(runWork) : runWork()
  }
  // Upgrade starts a new app-server only once nothing holds the old one.
  private renew(): Promise<void> | undefined {
    if (this.renewing || !this.idle() || !this.rpc) return this.renewing
    const rpc = this.rpc
    return (this.renewing = this.connection!.then(async ({ binary }) => {
      if (binary === undefined || binary === this.launch.binary?.()) return
      const loaded = await rpc.request<{ data: readonly string[] }>("thread/loaded/list", {}).catch(() => undefined)
      if (!loaded?.data.length && this.idle() && this.rpc === rpc) rpc.close(new Error("Codex was upgraded, so Comet started it again."))
    }).finally(() => (this.renewing = undefined)))
  }
  private async closed(threadId: string, refused = false) {
    if (refused && !this.closings.has(threadId)) this.closings.set(threadId, { resolver: Promise.withResolvers<void>() })
    const closing = this.closings.get(threadId)
    if (!closing) return
    await withTimeout(closing.resolver.promise, CLOSE_TIMEOUT_MS, () => new Error()).catch(() => undefined)
    this.forgetClosing(threadId, closing)
  }
  private async open(): Promise<Connection> {
    const binary = this.launch.binary?.(), ended = Promise.withResolvers<never>()
    ended.promise.catch(() => undefined)
    const rpc = new JsonRpc(this.launch(), {
      notification: (m, p) => this.route(m, p as ThreadParams),
      request: (m, p, id) => this.answer(m, p as ThreadParams, id),
      closed: (error) => { ended.reject(error); this.lost(rpc, error) },
    }, { versioned: false })
    this.rpc = rpc
    // An app-server that never answers its greeting is closed, so the next request starts a new process.
    const greeting = rpc.request<{ userAgent: string }>("initialize", { clientInfo: { name: "comet", title: "Comet", version: this.coreVersion }, capabilities: { experimentalApi: true, optOutNotificationMethods: IGNORED } })
    const { userAgent } = await deadline(rpc, greeting, INITIALIZE_TIMEOUT_MS, `Codex did not answer its first message in ${INITIALIZE_TIMEOUT_MS / 1000} seconds, so Comet stopped it. The next request starts it again.`).catch((e) => { rpc.close(); throw e })
    rpc.notify("initialized")
    return { rpc, version: /^[^/\s]+\/(\S+)/.exec(userAgent)?.[1], ended: ended.promise, binary }
  }
  private route(method: string, params: ThreadParams) {
    if (method === "thread/closed" && params?.threadId !== undefined) {
      const c = this.closings.get(params.threadId)
      if (c) { this.forgetClosing(params.threadId, c); if (c.idleClose) this.closeIfUnused(); else this.scheduleIdle() }
    }
    const owner = params?.threadId === undefined ? undefined : this.owners.get(params.threadId)
    if (owner) return owner.notify(method, params)
    for (const listener of this.listeners.get(method) ?? []) listener(params as never)
  }
  private answer(method: string, params: ThreadParams, id: RequestId) {
    const threadId = params?.threadId ?? params?.conversationId
    const reply = threadId === undefined ? undefined : this.owners.get(threadId)?.request(method, params, id)
    if (!reply) throw new RpcError("Comet does not handle that request.", METHOD_NOT_FOUND)
    return reply
  }
  private lost(rpc: JsonRpc, error: Error) {
    if (this.rpc !== rpc) return
    this.cancelIdle(true)
    this.hasActivity = false
    this.rpc = this.connection = undefined
    const owners = new Set(this.owners.values())
    this.owners.clear()
    for (const [threadId, closing] of this.closings) this.forgetClosing(threadId, closing)
    for (const owner of owners) owner.lost(error)
  }
}

// Match Codex's exact words only.
const archived = (e: unknown, id: string) => e instanceof RpcError && e.code === INVALID_REQUEST && (e.reason === `session ${id} is archived` || e.reason === `session ${id} is archived. Run \`codex unarchive ${id}\` to unarchive it first.`)
const stillClosing = (e: unknown, id: string) => e instanceof RpcError && e.code === INVALID_REQUEST && e.reason === `thread ${id} is closing; retry thread/resume after the thread is closed`
const deadline = <T>(rpc: JsonRpc, answer: Promise<T>, ms: number, msg: string) => withTimeout(answer, ms, () => { const err = new Error(msg); rpc.close(err); return err })
