import { dlopen } from "bun:ffi"
import { closeSync, constants, openSync } from "node:fs"
import { execOutput } from "../../platform/environment"

export const LIMIT = 256 * 1024
export interface Tty { stop(): void; start(): void }

export class TerminalFlow {
  private waiting = 0
  private stopped = false
  constructor(private readonly tty: Tty) {}
  came(data: Uint8Array | string) { this.waiting += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength; if (this.waiting > LIMIT) { this.stopped = true; this.tty.stop() } }
  taken(bytes: number) { this.waiting = Math.max(0, this.waiting - bytes); if (this.stopped && this.waiting <= LIMIT / 2) { this.stopped = false; this.tty.start() } }
  release() { this.waiting = 0; if (this.stopped) { this.stopped = false; this.tty.start() } }
}

let libc: { tcflow(fd: number, action: number): number } | undefined
const tcflow = (fd: number, action: number) => (libc ??= dlopen("libSystem.B.dylib", { tcflow: { args: ["int", "int"], returns: "int" } }).symbols).tcflow(fd, action)

export function shellTty(pid: number, runs: () => boolean): Tty {
  let device: string | undefined, stop = false, finding: Promise<void> | undefined
  const flow = () => {
    if (!device || !runs()) return
    try { const fd = openSync(device, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK); try { tcflow(fd, stop ? 1 : 2) } finally { closeSync(fd) } } catch {}
  }
  const set = (next: boolean) => {
    stop = next
    if (next) finding ??= execOutput(["/bin/ps", "-o", "tty=", "-p", `${pid}`]).then((r) => { const n = r.stdout.trim(); if (n.startsWith("tty")) device = `/dev/${n}`; flow() }, () => {})
    flow()
  }
  return { stop: () => set(true), start: () => set(false) }
}
