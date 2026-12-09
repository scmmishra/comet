/** How often the silence is counted. A count that comes late means the Mac slept, which is not the agent's silence, as in T3 Code. */
const COUNT_MS = 60_000
const LATE_MS = 10_000

/**
 * How long an agent has been silent, after T3 Code. The session starts the count again on each sign of life.
 * It does not count while `holds` says the silence is expected, such as while a request waits for the user.
 */
export class Silence {
  private timer?: ReturnType<typeof setTimeout>
  private silentMs = 0

  constructor(
    private readonly limitMs: number,
    private readonly holds: () => boolean,
    private readonly over: () => void,
  ) {}

  /** Counts from now. */
  restart() {
    this.silentMs = 0
    this.count()
  }

  clear() {
    clearTimeout(this.timer)
  }

  private count() {
    this.clear()
    const step = Math.min(COUNT_MS, this.limitMs - this.silentMs)
    const from = Date.now()
    this.timer = setTimeout(() => {
      const slept = Date.now() - from > step + LATE_MS
      if (slept || this.holds()) return this.restart()
      this.silentMs += step
      if (this.silentMs >= this.limitMs) this.over()
      else this.count()
    }, step)
  }
}
