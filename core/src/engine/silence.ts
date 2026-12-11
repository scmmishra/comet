export class Silence {
  private timer?: ReturnType<typeof setTimeout>
  private silentMs = 0

  constructor(private readonly limitMs: number, private readonly holds: () => boolean, private readonly over: () => void) {}

  restart() { this.silentMs = 0; this.count() }
  clear() { clearTimeout(this.timer) }

  private count() {
    this.clear()
    const step = Math.min(60_000, this.limitMs - this.silentMs), from = Date.now()
    this.timer = setTimeout(() => {
      // A late count means the Mac slept, which is not the agent's silence.
      if (Date.now() - from > step + 10_000 || this.holds()) return this.restart()
      this.silentMs += step
      if (this.silentMs >= this.limitMs) this.over()
      else this.count()
    }, step)
  }
}
