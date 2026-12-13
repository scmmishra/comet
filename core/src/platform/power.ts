import { spawn } from "./environment"

export interface PowerInput { readonly activeTurns: boolean; readonly stayAwakePluggedIn: boolean }
export interface PowerProcess { kill(): void }
export type PowerSpawner = (args: readonly string[]) => PowerProcess
export interface PowerAssertionOptions { readonly spawn?: PowerSpawner; readonly platform?: string; readonly pid?: number }

const defaultSpawner: PowerSpawner = (args) => {
  const child = spawn(["/usr/bin/caffeinate", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  return { kill: () => { try { child.kill() } catch {} } }
}

// Holds macOS sleep assertions via `/usr/bin/caffeinate -w <pid>`, so the OS releases them automatically if the core exits unexpectedly.
export class PowerAssertion {
  private current: { readonly signature: string; readonly child: PowerProcess } | undefined
  private stopped = false
  private readonly cfg

  constructor({ spawn: spawnFn = defaultSpawner, platform = process.platform, pid = process.pid }: PowerAssertionOptions = {}) {
    this.cfg = { spawn: spawnFn, platform, pid }
  }

  update({ activeTurns, stayAwakePluggedIn }: PowerInput): void {
    if (this.stopped || this.cfg.platform !== "darwin") return
    const flags = [...(activeTurns ? ["-i"] : []), ...(stayAwakePluggedIn ? ["-s"] : [])]
    if (flags.length === 0) return this.release()
    const signature = flags.join(" ")
    if (this.current?.signature === signature) return
    this.release()
    try { this.current = { signature, child: this.cfg.spawn([...flags, "-w", String(this.cfg.pid)]) } } catch { this.current = undefined }
  }

  stop(): void { this.stopped = true; this.release() }
  private release(): void { try { this.current?.child.kill() } catch {} this.current = undefined }
}
