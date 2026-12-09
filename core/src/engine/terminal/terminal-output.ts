/** How long output is gathered before it goes out. A frame is longer, so nothing shows later for it. */
export const GATHER_MS = 4

/**
 * What a terminal prints, in fewer binary frames. A PTY gives about a kilobyte at a time, so a busy program would fill
 * thousands of messages a second. The first output after a quiet moment goes out at once, as a typed key's echo must.
 */
export class TerminalOutput {
  private gathered: Uint8Array[] = []
  private stopWaiting: (() => void) | undefined

  constructor(
    private readonly send: (data: Uint8Array) => void,
    /** Runs `then` after a time, and gives what cancels it. */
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

  /** Sends what is gathered now, as the shell that printed it ends. */
  end() {
    this.stopWaiting?.()
    this.sendGathered()
    this.drop()
  }

  /** Forgets what is gathered, as nobody shows it any more. */
  drop() {
    this.gathered = []
    this.stopWaiting?.()
    this.stopWaiting = undefined
  }

  private sendGathered() {
    this.stopWaiting = undefined
    if (!this.gathered.length) return
    const data = this.gathered.length === 1 ? this.gathered[0]! : new Uint8Array(Buffer.concat(this.gathered))
    this.gathered = []
    this.stopWaiting = this.after(GATHER_MS, () => this.sendGathered())
    this.send(data)
  }
}
