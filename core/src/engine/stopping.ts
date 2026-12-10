import type { Emit } from "./driver"

const UNRESPONSIVE_AFTER_MS = 15_000

export class Stop {
  private timer?: ReturnType<typeof setTimeout>
  private asked = false

  constructor(private readonly emit: Emit) {}

  get pending() {
    return this.asked
  }

  begin(): boolean {
    if (this.asked) return false
    this.asked = true
    const since = Date.now()
    this.emit({ kind: "stopping", since, unresponsive: false })
    this.timer = setTimeout(() => this.asked && this.emit({ kind: "stopping", since, unresponsive: true }), UNRESPONSIVE_AFTER_MS)
    return true
  }

  clear() {
    this.asked = false
    clearTimeout(this.timer)
  }
}
