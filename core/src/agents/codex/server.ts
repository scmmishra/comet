import { version as coreVersion } from "../../../package.json"
import { JsonRpc, METHOD_NOT_FOUND, RpcError, type RequestId, type Transport } from "../../platform/json-rpc"
import { explainEnd, run } from "../../platform/process"
import { codexBinary, codexPath, CodexMissing } from "./executable"

/**
 * Starts an app-server and gives its stdio. A test passes its own. `binary` names the binary a launch runs now,
 * so an app-server that runs an older one can be started again.
 */
export type Launch = (() => Transport) & { readonly binary?: () => string | undefined }

/** How Comet names itself to Codex. The core does not know Comet's version, so it gives its own. */
const CLIENT_INFO = { name: "comet", title: "Comet", version: coreVersion }

/**
 * The notifications Comet does not read, which Codex sends many of in a turn: the whole turn's diff, the
 * output of commands and patches as it streams, and reasoning and plans as they stream. Comet reads each
 * item when it completes. Codex sends none of them to a client that opts out, after T3 Code.
 */
const IGNORED_NOTIFICATIONS = ["turn/diff/updated", "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/reasoning/textDelta", "item/plan/delta"]

/** How long Codex has to answer `initialize`, as in T3 Code. It answers in under a second, and a slow first start has room. */
const INITIALIZE_TIMEOUT_MS = 30_000

/**
 * The requests that start a thread or a turn, and how long Codex has to answer each, as in T3 Code. Codex
 * answers them at once, so silence this long means the app-server is stuck. Other requests may wait on the
 * network or the user, and have no deadline.
 */
const DEADLINE_METHODS = new Set(["thread/start", "thread/resume", "turn/start", "config/read"])
const REQUEST_TIMEOUT_MS = 2 * 60_000

/** How long a resume waits for Codex to close a thread Comet let go of, as in T3 Code. */
const CLOSE_TIMEOUT_MS = 10_000

/** The code of Codex's answer to a request it refuses, such as a resume of a thread it does not have. */
export const INVALID_REQUEST = -32600

/**
 * Runs `codex app-server`, which speaks one JSON message per line over stdio. It throws `CodexMissing` when
 * Comet finds no Codex. If the process ends, the error says how and what it printed on stderr. Codex keeps a
 * thread loaded for a while after its last unsubscribe, with the config it loaded with, so Comet asks it to
 * unload at once, after T3 Code. A Codex older than 0.154 does not know the key, and ignores it.
 */
export const launchCodex: Launch = Object.assign(
  () => {
    const path = codexPath()
    if (!path) throw new CodexMissing()
    return explainEnd(run([path, "app-server", "-c", "thread_unload_delay_secs=0"]), "Codex")
  },
  { binary: codexBinary },
)

/** What a request or a notification about one thread carries. Codex's older approvals name the thread `conversationId`. */
export type ThreadParams = { readonly threadId?: string; readonly conversationId?: string } & Record<string, unknown>

/** Whoever drives a thread: a session, which hears the thread's notifications and answers its requests. */
export interface ThreadOwner {
  notify(method: string, params: ThreadParams): void
  /**
   * Answers a request about the thread, which may wait for the user, or gives undefined for a request it
   * does not handle. `id` is the request's JSON-RPC id, which Codex names when it settles the request itself.
   */
  request(method: string, params: ThreadParams, id: RequestId): Promise<unknown> | undefined
  /** The app-server is gone, and with it every thread it had loaded. */
  lost(error: Error): void
}

type Listener = (params: never) => void

/** A running app-server: its connection, its version, and what fails with its error once its process ends. */
interface Connection {
  readonly rpc: JsonRpc
  readonly version?: string
  readonly ended: Promise<never>
  /** The binary it runs, as `Launch.binary` named it at launch. */
  readonly binary?: string
}

/**
 * One Codex app-server, shared by Comet's Codex sessions, its thread list and its settings. It starts on
 * the first request. Codex keeps many threads in one process, so the server sends each thread's messages
 * to the owner that claimed the thread. If the process ends, every owner hears so, and the next request
 * starts a new process.
 */
export class AppServer {
  private connection?: Promise<Connection>
  private rpc?: JsonRpc
  private readonly owners = new Map<string, ThreadOwner>()
  private readonly listeners = new Map<string, Set<Listener>>()
  /** The threads Comet let go of that Codex has not closed yet, each with what settles once it has. */
  private readonly closings = new Map<string, PromiseWithResolvers<void>>()
  /** How many requests and other work wait on the app-server now. A restart would fail them. */
  private busy = 0
  /** The check for an app-server that runs an older binary, while one runs. */
  private renewing?: Promise<void>

  constructor(private readonly launch: Launch) {}

  /**
   * Asks the app-server, starting it first if it is not running. An app-server that misses a request's
   * deadline is closed, so the next request starts a new one. The request is not sent again, after T3 Code,
   * since no one knows whether Codex acted on it.
   */
  request<T>(method: string, params?: unknown): Promise<T> {
    return this.using(async () => {
      const { rpc } = await this.connect()
      const asked = rpc.request<T>(method, params)
      return DEADLINE_METHODS.has(method) ? deadline(rpc, asked, REQUEST_TIMEOUT_MS, `Codex did not answer ${method} in ${REQUEST_TIMEOUT_MS / 60_000} minutes, so Comet stopped it. The next request starts it again.`) : asked
    })
  }

  /** Runs `work` on the app-server, after starting it again if Codex was upgraded meanwhile. */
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

  /**
   * Ends an app-server that runs an older Codex than the one installed now, once nothing uses it, so the next
   * request starts the new one and an upgrade needs no restart of Comet. Nothing uses it when no request or other
   * work waits on it, Comet holds none of its threads, and Codex says it has none loaded.
   */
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

  /** Whether no work waits on the app-server, and Comet holds none of its threads. */
  private idle() {
    return this.busy === 0 && this.owners.size === 0 && this.closings.size === 0
  }

  /**
   * Resumes or forks a saved thread. Codex refuses a thread archived elsewhere, such as in its own app, so
   * the thread is unarchived and tried once more, after T3 Code. A resume waits until Codex has closed a
   * thread Comet let go of. Until then, it would rejoin the thread with the config it loaded with, which holds
   * a closed session's token for Comet's tools, or Codex refuses it as closing. A refused resume waits and
   * tries once more.
   */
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

  /**
   * Lets a thread go, so Codex unloads it once no one else holds it. A resume of the thread waits until Codex
   * says it has closed it. A thread Codex had not loaded, or that this app-server did not hold, closes at
   * once. One whose unsubscribe fails is not waited for.
   */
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

  /**
   * Waits until Codex has closed a thread Comet let go of, for up to `CLOSE_TIMEOUT_MS`. `refused` says Codex
   * refused the thread as closing, so it waits even when Comet did not let the thread go itself.
   */
  private async closed(threadId: string, refused = false) {
    if (refused && !this.closings.has(threadId)) this.closings.set(threadId, Promise.withResolvers())
    const closing = this.closings.get(threadId)
    if (!closing) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([closing.promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_TIMEOUT_MS)))])
    clearTimeout(timer)
    // A thread that never said it closed is not waited for again.
    this.forgetClosing(threadId, closing)
  }

  /** Settles the wait for a thread to close, unless a later unsubscribe has replaced it. */
  private forgetClosing(threadId: string, closing: PromiseWithResolvers<void>) {
    closing.resolve()
    if (this.closings.get(threadId) === closing) this.closings.delete(threadId)
  }

  /** The Codex version that runs, as its handshake reports it. */
  async version(): Promise<string | undefined> {
    await this.renew()
    return (await this.connect()).version
  }

  /** Whether an app-server process runs now. */
  get running() {
    return this.rpc !== undefined
  }

  /**
   * Runs `work` on the app-server, such as a sign-in that waits for a notification. It fails with the
   * app-server's error if the process ends first, since nothing would answer it then.
   */
  async whileRunning<T>(work: () => Promise<T>): Promise<T> {
    return this.using(async () => {
      const { ended } = await this.connect()
      return Promise.race([work(), ended])
    })
  }

    /** Sends a thread's notifications and requests to `owner`, until the returned function releases it. */
  own(threadId: string, owner: ThreadOwner): () => void {
    this.owners.set(threadId, owner)
    return () => this.owners.get(threadId) === owner && this.owners.delete(threadId)
  }

  /** Calls `listener` with each notification of `method` that is about no thread, such as a rate-limit update. */
  on<T>(method: string, listener: (params: T) => void): () => void {
    const set = this.listeners.get(method) ?? new Set()
    set.add(listener as Listener)
    this.listeners.set(method, set)
    return () => set.delete(listener as Listener)
  }

  /** Ends the app-server. Its threads' owners hear it is gone. */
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
    // Nothing may wait on it, and its failure is not an error then.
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

  /**
   * Greets the app-server. One that never answers would hold every request behind it, so the greeting fails
   * after `INITIALIZE_TIMEOUT_MS`. An app-server whose greeting fails is closed, or it would run on with
   * nothing to reach it. Closing it clears the connection, so the next request starts a new process.
   */
  private async greet(rpc: JsonRpc) {
    const greeting = rpc.request<{ userAgent: string }>("initialize", { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true, optOutNotificationMethods: IGNORED_NOTIFICATIONS } })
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
    // The threads unloaded with the process.
    for (const [threadId, closing] of this.closings) this.forgetClosing(threadId, closing)
    for (const owner of owners) owner.lost(error)
  }
}

/**
 * Whether Codex refused a thread because it is archived. Only its exact answers count, as T3 Code's tests
 * record them: the older one, and the one that names the command that unarchives it.
 */
function archived(error: unknown, threadId: string): boolean {
  if (!(error instanceof RpcError) || error.code !== INVALID_REQUEST) return false
  const said = `session ${threadId} is archived`
  return error.reason === said || error.reason === `${said}. Run \`codex unarchive ${threadId}\` to unarchive it first.`
}

/** Whether Codex refused a resume because it is still unloading the thread. Only its exact answer counts, as T3 Code's tests record it. */
const stillClosing = (error: unknown, threadId: string) => error instanceof RpcError && error.code === INVALID_REQUEST && error.reason === `thread ${threadId} is closing; retry thread/resume after the thread is closed`

/**
 * Waits for `answer`, and closes the app-server if it takes longer than `ms`. The request, every other
 * request still waiting and each thread's owner fail with `message`.
 */
async function deadline<T>(rpc: JsonRpc, answer: Promise<T>, ms: number, message: string): Promise<T> {
  const timer = setTimeout(() => rpc.close(new Error(message)), ms)
  try {
    return await answer
  } finally {
    clearTimeout(timer)
  }
}

/** Codex's version from its user agent, such as "comet/0.167.0 (Mac OS 26.6.2; arm64) …". */
const installedVersion = (userAgent: string) => /^[^/\s]+\/(\S+)/.exec(userAgent)?.[1]
