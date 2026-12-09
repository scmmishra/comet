import { dlopen } from "bun:ffi"
import { closeSync, constants, openSync } from "node:fs"
import { spawn } from "../../platform/environment"

/** How much output may wait for the app before its terminal is stopped, in bytes. Ctrl+C waits behind this much. */
export const LIMIT = 256 * 1024

/** A terminal device, whose output can be stopped. The program that prints then waits, and nothing is lost. */
export interface Tty {
  stop(): void
  start(): void
}

/**
 * Stops a terminal while the app has more of its output to take than it should hold. Without it, a program that
 * prints faster than the app reads would grow the app's memory for as long as it runs.
 */
export class TerminalFlow {
  private waiting = 0
  private stopped = false

  constructor(private readonly tty: Tty) {}

  came(data: Uint8Array | string) {
    this.waiting += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength
    if (this.waiting <= LIMIT) return
    // Again for all that comes after a stop: the kernel starts the output of a terminal that hears Ctrl+C.
    this.stopped = true
    this.tty.stop()
  }

  /** The app took in this many bytes. */
  taken(bytes: number) {
    this.waiting = Math.max(0, this.waiting - bytes)
    if (!this.stopped || this.waiting > LIMIT / 2) return
    this.stopped = false
    this.tty.start()
  }
}

/** <termios.h> on macOS. */
const TCOOFF = 1
const TCOON = 2

let libc: { tcflow(fd: number, action: number): number } | undefined
const tcflow = (fd: number, action: number) => (libc ??= dlopen("libSystem.B.dylib", { tcflow: { args: ["int", "int"], returns: "int" } }).symbols).tcflow(fd, action)

/**
 * The terminal the shell `pid` runs on. Bun's Terminal cannot stop reading, and does not say which device it is, so
 * `ps` names it, the first time it must stop. `runs` says whether the shell still does: its device may go to
 * another program's terminal once it has ended.
 */
export function shellTty(pid: number, runs: () => boolean): Tty {
  let device: string | undefined
  let stop = false
  const flow = () => {
    if (!device || !runs()) return
    try {
      // Not held open, as the PTY ends only once nothing holds it.
      const fd = openSync(device, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK)
      try {
        tcflow(fd, stop ? TCOOFF : TCOON)
      } finally {
        closeSync(fd)
      }
    } catch {
      // The shell ended, and its device with it. Or the system cannot stop it, and it has no bound.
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
      // A terminal whose device is not found has no bound.
      finding ??= find().catch(() => {})
      flow()
    },
    start() {
      stop = false
      flow()
    },
  }
}
