import { dlopen } from "bun:ffi"
import { closeSync, constants, openSync } from "node:fs"
import { spawn } from "../../platform/environment"

export const LIMIT = 256 * 1024

export interface Tty {
  stop(): void
  start(): void
}

export class TerminalFlow {
  private waiting = 0
  private stopped = false

  constructor(private readonly tty: Tty) {}

  came(data: Uint8Array | string) {
    this.waiting += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength
    if (this.waiting <= LIMIT) return
    this.stopped = true
    this.tty.stop()
  }

  taken(bytes: number) {
    this.waiting = Math.max(0, this.waiting - bytes)
    if (!this.stopped || this.waiting > LIMIT / 2) return
    this.stopped = false
    this.tty.start()
  }
}

const TCOOFF = 1
const TCOON = 2

let libc: { tcflow(fd: number, action: number): number } | undefined
const tcflow = (fd: number, action: number) => (libc ??= dlopen("libSystem.B.dylib", { tcflow: { args: ["int", "int"], returns: "int" } }).symbols).tcflow(fd, action)

export function shellTty(pid: number, runs: () => boolean): Tty {
  let device: string | undefined
  let stop = false
  const flow = () => {
    if (!device || !runs()) return
    try {
      const fd = openSync(device, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK)
      try {
        tcflow(fd, stop ? TCOOFF : TCOON)
      } finally {
        closeSync(fd)
      }
    } catch {
    }
  }
  let finding: Promise<void> | undefined
  const find = async () => {
    const name = (await new Response(spawn(["/bin/ps", "-o", "tty=", "-p", `${pid}`]).stdout).text()).trim()
    if (name.startsWith("tty")) device = `/dev/${name}`
    flow()
  }
  return {
    stop() {
      stop = true
      finding ??= find().catch(() => {})
      flow()
    },
    start() {
      stop = false
      flow()
    },
  }
}
