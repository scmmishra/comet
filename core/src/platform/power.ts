import { spawn } from "./environment"

export interface PowerInput {
  readonly activeTurns: boolean
  readonly stayAwakePluggedIn: boolean
}

export interface PowerProcess {
  kill(): void
}

export type PowerSpawner = (args: readonly string[]) => PowerProcess

export interface PowerAssertionOptions {
  readonly spawn?: PowerSpawner
  readonly platform?: string
  readonly pid?: number
}

const defaultSpawner: PowerSpawner = (args) => {
  const child = spawn(["/usr/bin/caffeinate", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  return { kill: () => { try { child.kill() } catch {} } }
}

// Holds macOS sleep assertions via `/usr/bin/caffeinate -w <pid>`, so the OS releases them automatically if the core exits unexpectedly.
export class PowerAssertion {
  private current: { readonly signature: string; readonly child: PowerProcess } | undefined
  private stopped = false
  private readonly spawn: PowerSpawner
  private readonly platform: string
  private readonly pid: number

  constructor(options: PowerAssertionOptions = {}) {
    this.spawn = options.spawn ?? defaultSpawner
    this.platform = options.platform ?? process.platform
    this.pid = options.pid ?? process.pid
  }

  update({ activeTurns, stayAwakePluggedIn }: PowerInput): void {
    if (this.stopped || this.platform !== "darwin") return
    const flags: string[] = []
    if (activeTurns) flags.push("-i")
    if (stayAwakePluggedIn) flags.push("-s")
    if (flags.length === 0) {
      this.release()
      return
    }
    const args = [...flags, "-w", String(this.pid)]
    const signature = flags.join(" ")
    if (this.current?.signature === signature) return
    this.release()
    try {
      this.current = { signature, child: this.spawn(args) }
    } catch {
      this.current = undefined
    }
  }

  stop(): void {
    this.stopped = true
    this.release()
  }

  private release(): void {
    if (!this.current) return
    try {
      this.current.child.kill()
    } catch {}
    this.current = undefined
  }
}
