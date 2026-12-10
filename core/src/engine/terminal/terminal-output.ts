export const GATHER_MS = 4

export class TerminalOutput {
  private gathered: Uint8Array[] = []
  private stopWaiting: (() => void) | undefined

  constructor(
    private readonly send: (data: Uint8Array) => void,
    private readonly after: (ms: number, then: () => void) => () => void = (ms, then) => {
      const timer = setTimeout(then, ms)
      return () => clearTimeout(timer)
    },
  ) {}

  push(data: Uint8Array) {
    if (!data.byteLength) return
    this.gathered.push(data)
    if (!this.stopWaiting) this.sendGathered()
  }

  end() {
    this.stopWaiting?.()
    this.sendGathered()
    this.drop()
  }

  drop() {
    this.gathered = []
    this.stopWaiting?.()
    this.stopWaiting = undefined
  }

  private sendGathered() {
    this.stopWaiting = undefined
    if (!this.gathered.length) return
    const data = this.gathered.length === 1 ? this.gathered[0]! : Buffer.concat(this.gathered)
    this.gathered = []
    this.stopWaiting = this.after(GATHER_MS, () => this.sendGathered())
    this.send(data)
  }
}
