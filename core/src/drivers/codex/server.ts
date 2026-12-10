import { JsonRpc, METHOD_NOT_FOUND, RpcError, type RequestId, type Transport } from "../../platform/json-rpc"
import { explainEnd, run } from "../../platform/process"
import { codexBinary, codexPath, CodexMissing } from "./executable"

export type Launch = (() => Transport) & { readonly binary?: () => string | undefined }

const IGNORED_NOTIFICATIONS = ["turn/diff/updated", "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/reasoning/textDelta", "item/plan/delta"]

const INITIALIZE_TIMEOUT_MS = 30_000

const DEADLINE_METHODS = new Set(["thread/start", "thread/resume", "turn/start", "config/read"])
const REQUEST_TIMEOUT_MS = 2 * 60_000

const CLOSE_TIMEOUT_MS = 10_000

export const INVALID_REQUEST = -32600

export const launchCodex: Launch = Object.assign(
  () => {
    const path = codexPath()
    if (!path) throw new CodexMissing()
    return explainEnd(run([path, "app-server", "-c", "thread_unload_delay_secs=0"]), "Codex")
  },
  { binary: codexBinary },
)

export type ThreadParams = { readonly threadId?: string; readonly conversationId?: string } & Record<string, unknown>

export interface ThreadOwner {
  notify(method: string, params: ThreadParams): void
  request(method: string, params: ThreadParams, id: RequestId): Promise<unknown> | undefined
  lost(error: Error): void
}

type Listener = (params: never) => void

interface Connection {
  readonly rpc: JsonRpc
  readonly version?: string
  readonly ended: Promise<never>
  readonly binary?: string
}

export class AppServer {
  private connection?: Promise<Connection>
  private rpc?: JsonRpc
  private readonly owners = new Map<string, ThreadOwner>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly closings = new Map<string, PromiseWithResolvers<void>>()
  private busy = 0
  private renewing?: Promise<void>

  constructor(
    private readonly launch: Launch,
    private readonly coreVersion = "0.0.0",
  ) {}

  request<T>(method: string, params?: unknown): Promise<T> {
    return this.using(async () => {
      const { rpc } = await this.connect()
      const asked = rpc.request<T>(method, params)
      return DEADLINE_METHODS.has(method) ? deadline(rpc, asked, REQUEST_TIMEOUT_MS, `Codex did not answer ${method} in ${REQUEST_TIMEOUT_MS / 60_000} minutes, so Comet stopped it. The next request starts it again.`) : asked
    })
  }

  private using<T>(work: () => Promise<T>): Promise<T> {
    const run = async () => {
      this.busy++
      try {
        return await work()
      } finally {
        this.busy--
      }
    }
    const renewing = this.renew()
    return renewing ? renewing.then(run) : run()
  }

  private renew(): Promise<void> | undefined {
    if (this.renewing) return this.renewing
    if (!this.idle() || !this.rpc) return
    const rpc = this.rpc
    return (this.renewing = this.connection!.then(async ({ binary }) => {
      if (binary === undefined || binary === this.launch.binary?.()) return
      const loaded = await rpc.request<{ data: readonly string[] }>("thread/loaded/list", {}).catch(() => undefined)
      if (loaded?.data.length || !this.idle() || this.rpc !== rpc) return
      rpc.close(new Error("Codex was upgraded, so Comet started it again."))
    }).finally(() => (this.renewing = undefined)))
  }

  private idle() {
    return this.busy === 0 && this.owners.size === 0 && this.closings.size === 0
  }

  async reopen<T>(method: "thread/resume" | "thread/fork", params: { readonly threadId: string } & Record<string, unknown>): Promise<T> {
    const { threadId } = params
    if (method === "thread/resume") await this.closed(threadId)
    try {
      return await this.request<T>(method, params)
    } catch (error) {
      if (archived(error, threadId)) await this.request("thread/unarchive", { threadId })
      else if (method === "thread/resume" && stillClosing(error, threadId)) await this.closed(threadId, true)
      else throw error
      return this.request<T>(method, params)
    }
  }

  async unsubscribe(threadId: string): Promise<void> {
    const pending = this.closings.get(threadId)
    const closing = pending ?? Promise.withResolvers<void>()
    this.closings.set(threadId, closing)
    const status = await this.request<{ status: string }>("thread/unsubscribe", { threadId }).then(
      (answer) => answer.status,
      () => undefined,
    )
    if (status === undefined || status === "notLoaded" || (status === "notSubscribed" && !pending)) this.forgetClosing(threadId, closing)
  }

  private async closed(threadId: string, refused = false) {
    if (refused && !this.closings.has(threadId)) this.closings.set(threadId, Promise.withResolvers())
    const closing = this.closings.get(threadId)
    if (!closing) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([closing.promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_TIMEOUT_MS)))])
    clearTimeout(timer)
    this.forgetClosing(threadId, closing)
  }

  private forgetClosing(threadId: string, closing: PromiseWithResolvers<void>) {
    closing.resolve()
    if (this.closings.get(threadId) === closing) this.closings.delete(threadId)
  }

  async version(): Promise<string | undefined> {
    await this.renew()
    return (await this.connect()).version
  }

  get running() {
    return this.rpc !== undefined
  }

  async whileRunning<T>(work: () => Promise<T>): Promise<T> {
    return this.using(async () => {
      const { ended } = await this.connect()
      return Promise.race([work(), ended])
    })
  }

  own(threadId: string, owner: ThreadOwner): () => void {
    this.owners.set(threadId, owner)
    return () => this.owners.get(threadId) === owner && this.owners.delete(threadId)
  }

  on<T>(method: string, listener: (params: T) => void): () => void {
    const set = this.listeners.get(method) ?? new Set()
    set.add(listener as Listener)
    this.listeners.set(method, set)
    return () => set.delete(listener as Listener)
  }

  close() {
    this.rpc?.close()
  }

  private connect() {
    this.connection ??= this.open().catch((error) => {
      this.connection = undefined
      throw error
    })
    return this.connection
  }

  private async open(): Promise<Connection> {
    const binary = this.launch.binary?.()
    const ended = Promise.withResolvers<never>()
    ended.promise.catch(() => undefined)
    const rpc = new JsonRpc(
      this.launch(),
      {
        notification: (method, params) => this.route(method, params as ThreadParams),
        request: (method, params, id) => this.answer(method, params as ThreadParams, id),
        closed: (error) => {
          ended.reject(error)
          this.lost(rpc, error)
        },
      },
      { versioned: false },
    )
    this.rpc = rpc
    const { userAgent } = await this.greet(rpc)
    rpc.notify("initialized")
    return { rpc, version: installedVersion(userAgent), ended: ended.promise, binary }
  }

  // An app-server that never answers its greeting is closed, so the next request starts a new process.
  private async greet(rpc: JsonRpc) {
    const clientInfo = { name: "comet", title: "Comet", version: this.coreVersion }
    const greeting = rpc.request<{ userAgent: string }>("initialize", { clientInfo, capabilities: { experimentalApi: true, optOutNotificationMethods: IGNORED_NOTIFICATIONS } })
    try {
      return await deadline(rpc, greeting, INITIALIZE_TIMEOUT_MS, `Codex did not answer its first message in ${INITIALIZE_TIMEOUT_MS / 1000} seconds, so Comet stopped it. The next request starts it again.`)
    } catch (error) {
      rpc.close()
      throw error
    }
  }

  private route(method: string, params: ThreadParams) {
    const closing = method === "thread/closed" && params?.threadId !== undefined ? this.closings.get(params.threadId) : undefined
    if (closing) this.forgetClosing(params.threadId!, closing)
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
    this.rpc = undefined
    this.connection = undefined
    const owners = new Set(this.owners.values())
    this.owners.clear()
    for (const [threadId, closing] of this.closings) this.forgetClosing(threadId, closing)
    for (const owner of owners) owner.lost(error)
  }
}

// Match Codex's exact words only.
function archived(error: unknown, threadId: string): boolean {
  if (!(error instanceof RpcError) || error.code !== INVALID_REQUEST) return false
  const said = `session ${threadId} is archived`
  return error.reason === said || error.reason === `${said}. Run \`codex unarchive ${threadId}\` to unarchive it first.`
}

// Match Codex's exact words only.
const stillClosing = (error: unknown, threadId: string) => error instanceof RpcError && error.code === INVALID_REQUEST && error.reason === `thread ${threadId} is closing; retry thread/resume after the thread is closed`

async function deadline<T>(rpc: JsonRpc, answer: Promise<T>, ms: number, message: string): Promise<T> {
  const timer = setTimeout(() => rpc.close(new Error(message)), ms)
  try {
    return await answer
  } finally {
    clearTimeout(timer)
  }
}

const installedVersion = (userAgent: string) => /^[^/\s]+\/(\S+)/.exec(userAgent)?.[1]
