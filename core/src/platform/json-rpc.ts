import { errorMessage } from "./errors"

export interface Transport {
  readonly lines: AsyncIterable<string>
  write(line: string): void
  close(): void
}

export type RequestId = number | string
export type LateSettlement<T = unknown> = { readonly ok: true; readonly result: T } | { readonly ok: false; readonly error: Error }
export const METHOD_NOT_FOUND = -32601
const INTERNAL_ERROR = -32603, MAX_LATE = 128

export class RpcError extends Error {
  readonly reason: string
  constructor(message: string, readonly code?: number, readonly detail?: string) {
    super(detail && !message.includes(detail) ? `${message}\n\n${detail}` : message)
    this.reason = message
  }
}

function errorDetail(data: unknown): string | undefined {
  const detail = data && typeof data === "object" && "details" in data ? data.details : data
  return typeof detail === "string" ? detail.trim() || undefined : undefined
}

type Message = { readonly id?: RequestId; readonly method?: string; readonly params?: unknown; readonly result?: unknown; readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown } }
interface Handlers { readonly notification: (method: string, params: unknown) => void; readonly request: (method: string, params: unknown, id: RequestId) => unknown; readonly closed: (error: Error) => void }
interface Options { readonly versioned: boolean; readonly stray?: (line: string) => void }

export class JsonRpc {
  private nextId = 1
  private readonly waiting = new Map<RequestId, { resolve(value: unknown): void; reject(error: Error): void; cleanup?: () => void }>()
  private readonly late = new Map<RequestId, (settlement: LateSettlement<unknown>) => void>()
  private ended?: Error

  constructor(private readonly transport: Transport, private readonly handlers: Handlers, private readonly options: Options) {
    void this.read()
  }

  request<T = unknown>(method: string, params?: unknown, options?: { readonly signal?: AbortSignal; readonly onLate?: (settlement: LateSettlement<T>) => void }): Promise<T> {
    if (this.ended) return Promise.reject(this.ended)
    const signal = options?.signal
    if (signal?.aborted) return Promise.reject(abortError(signal))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const entry: { resolve(value: unknown): void; reject(error: Error): void; cleanup?: () => void } = { resolve: resolve as (value: unknown) => void, reject }
      if (signal) {
        const onAbort = () => {
          if (!this.waiting.delete(id)) return
          if (options?.onLate) {
            if (this.late.size >= MAX_LATE) this.late.delete(this.late.keys().next().value!)
            this.late.set(id, options.onLate as (settlement: LateSettlement<unknown>) => void)
          }
          reject(abortError(signal))
        }
        entry.cleanup = () => signal.removeEventListener("abort", onAbort)
        signal.addEventListener("abort", onAbort, { once: true })
      }
      this.waiting.set(id, entry)
      this.write({ id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  notify(method: string, params?: unknown) {
    if (!this.ended) this.write({ method, ...(params === undefined ? {} : { params }) })
  }

  close(reason = new Error("The connection was closed.")) {
    this.end(reason)
    this.transport.close()
  }

  private write(message: Message) {
    this.transport.write(JSON.stringify(this.options.versioned ? { jsonrpc: "2.0", ...message } : message))
  }

  private async read() {
    try {
      for await (const line of this.transport.lines) {
        if (!line.trim()) continue
        let message: Message
        try { message = JSON.parse(line) } catch { this.options.stray?.(line); continue }
        this.take(message)
      }
      this.end(new Error("The agent's process ended."))
    } catch (error) {
      this.end(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private take(message: Message) {
    if (message.method === undefined) return this.settle(message)
    if (message.id === undefined) return this.handlers.notification(message.method, message.params)
    const id = message.id
    Promise.resolve()
      .then(() => this.handlers.request(message.method!, message.params, id))
      .then(
        (result) => this.ended || this.write({ id, result: result ?? null }),
        (error) => this.ended || this.write({ id, error: { code: error instanceof RpcError && error.code !== undefined ? error.code : INTERNAL_ERROR, message: errorMessage(error) } }),
      )
  }

  private settle(message: Message) {
    const waiting = message.id === undefined ? undefined : this.waiting.get(message.id)
    if (!waiting) {
      const late = message.id === undefined ? undefined : this.late.get(message.id)
      if (!late) return
      this.late.delete(message.id!)
      const settlement: LateSettlement<unknown> = message.error
        ? { ok: false, error: new RpcError(message.error.message ?? "The agent answered with an error.", message.error.code, errorDetail(message.error.data)) }
        : { ok: true, result: message.result }
      try { void Promise.resolve(late(settlement)).catch(() => undefined) } catch {}
      return
    }
    this.waiting.delete(message.id!)
    waiting.cleanup?.()
    if (message.error) waiting.reject(new RpcError(message.error.message ?? "The agent answered with an error.", message.error.code, errorDetail(message.error.data)))
    else waiting.resolve(message.result)
  }

  private end(error: Error) {
    if (this.ended) return
    this.ended = error
    for (const { reject, cleanup } of this.waiting.values()) {
      cleanup?.()
      reject(error)
    }
    this.waiting.clear()
    this.late.clear()
    this.handlers.closed(error)
  }
}

const abortError = (signal: AbortSignal) => (signal.reason instanceof Error ? signal.reason : new Error("The request was aborted."))
