const CANCELLED = "Cancelled."

export const abortError = (what?: string): Error => Object.assign(new Error(what ? `${what} was aborted.` : CANCELLED), { name: "AbortError" })

export function whenAborted(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) return reject(new Error(CANCELLED))
    signal.addEventListener("abort", () => reject(new Error(CANCELLED)), { once: true })
  })
  // A race that ends first leaves this unawaited, and its rejection must not surface.
  aborted.catch(() => undefined)
  return aborted
}

export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, what?: string): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(what))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(what))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

export function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms)
      timer.unref()
    }),
  ]).finally(() => clearTimeout(timer))
}

export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private ended = false

  push(item: T) {
    if (this.ended) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close() {
    if (this.ended) return
    this.ended = true
    while (this.waiters.length) this.waiters.shift()!({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => this.waiters.push(resolve))
      },
    }
  }
}

export class InFlight<T> {
  private readonly active = new Map<string, { readonly controller: AbortController; readonly promise: Promise<T>; waiters: number }>()

  run(key: string, work: (signal: AbortSignal) => Promise<T>, options?: { readonly signal?: AbortSignal; readonly fresh?: boolean; readonly label?: string }): Promise<T> {
    const { signal, fresh = false, label } = options ?? {}
    if (signal?.aborted) return Promise.reject(abortError(label))
    let entry = fresh ? undefined : this.active.get(key)
    if (!entry) {
      const controller = new AbortController()
      let raw: Promise<T>
      try { raw = work(controller.signal) } catch (error) { raw = Promise.reject(error) }
      const created = {
        controller,
        waiters: 0,
        promise: raw.finally(() => { if (this.active.get(key) === created) this.active.delete(key) }),
      }
      created.promise.catch(() => undefined)
      this.active.set(key, created)
      entry = created
    }
    const target = entry
    target.waiters++
    let released = false
    const release = (aborted: boolean) => {
      if (released) return
      released = true
      if (--target.waiters === 0 && aborted) {
        if (this.active.get(key) === target) this.active.delete(key)
        target.controller.abort()
      }
    }
    if (!signal) return target.promise.finally(() => release(false))
    const onAbort = () => release(true)
    signal.addEventListener("abort", onAbort, { once: true })
    return untilAborted(target.promise, signal, label).finally(() => {
      signal.removeEventListener("abort", onAbort)
      release(false)
    })
  }

  clear() { this.active.clear() }
}
