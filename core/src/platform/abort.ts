/** What an action the user stopped fails with. The registry knows it by its signal, so the user never reads it. */
const CANCELLED = "Cancelled."

/** Builds an `AbortError` matching Web/Bun fetch/spawn conventions. */
export function abortError(what?: string): Error {
  return Object.assign(new Error(what ? `${what} was aborted.` : CANCELLED), { name: "AbortError" })
}

/** A promise that fails once `signal` aborts, to race against work the user may stop. It never settles otherwise. */
export function whenAborted(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) return reject(new Error(CANCELLED))
    signal.addEventListener("abort", () => reject(new Error(CANCELLED)), { once: true })
  })
  // A race that ends first leaves this one unawaited, and its rejection must not surface on its own.
  aborted.catch(() => undefined)
  return aborted
}

/** Resolves with `promise`, or rejects with an `AbortError` as soon as `signal` aborts. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, what?: string): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(what))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(what))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

interface InFlightEntry<T> {
  readonly controller: AbortController
  readonly promise: Promise<T>
  waiters: number
}

/**
 * Deduplicates concurrent async work by key while cancelling the underlying task only when every
 * active waiter aborts. Pass `fresh: true` when the caller must observe state after its own call
 * (e.g. checkpoints or safety backups) rather than joining an earlier in-flight read.
 */
export class InFlight<T> {
  private readonly active = new Map<string, InFlightEntry<T>>()

  run(
    key: string,
    work: (signal: AbortSignal) => Promise<T>,
    options?: { readonly signal?: AbortSignal; readonly fresh?: boolean; readonly label?: string },
  ): Promise<T> {
    const { signal, fresh = false, label } = options ?? {}
    if (signal?.aborted) return Promise.reject(abortError(label))
    let entry = fresh ? undefined : this.active.get(key)
    if (!entry) {
      const controller = new AbortController()
      let raw: Promise<T>
      try {
        raw = work(controller.signal)
      } catch (error) {
        raw = Promise.reject(error)
      }
      const created: InFlightEntry<T> = {
        controller,
        waiters: 0,
        promise: raw.finally(() => {
          if (this.active.get(key) === created) this.active.delete(key)
        }),
      }
      // Prevent unhandled rejections if every waiter aborts before `work` settles.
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
      target.waiters--
      if (aborted && target.waiters === 0) {
        if (this.active.get(key) === target) this.active.delete(key)
        target.controller.abort()
      }
    }
    if (!signal) {
      return target.promise.finally(() => release(false))
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        release(true)
        reject(abortError(label))
      }
      signal.addEventListener("abort", onAbort, { once: true })
      target.promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort)
          release(false)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener("abort", onAbort)
          release(false)
          reject(error)
        },
      )
    })
  }

  clear() {
    this.active.clear()
  }
}
