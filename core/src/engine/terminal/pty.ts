import type { Subprocess } from "bun"
import { existsSync } from "node:fs"
import { constants } from "node:os"
import { spawn, spawnSync } from "../../platform/environment"

export interface Exit { readonly code: number; readonly killed: boolean }
export interface PtyOptions {
  readonly cwd: string; readonly cols: number; readonly rows: number; readonly env?: Record<string, string>
  data(bytes: Uint8Array): void; exit(exit: Exit): void
}

const exitOf = ({ exitCode, signalCode }: Subprocess): Exit =>
  exitCode !== null ? { code: exitCode, killed: false } : { code: 128 + (typeof signalCode === "string" ? constants.signals[signalCode] : (signalCode ?? 0)), killed: true }
let region: string | undefined
const userRegion = () => (region ??= spawnSync(["/usr/bin/defaults", "read", "-g", "AppleLocale"]).stdout?.toString() ?? "")

export function locale(env: NodeJS.ProcessEnv, readRegion: () => string = userRegion): Record<string, string> {
  if (env.LANG || env.LC_ALL || env.LC_CTYPE) return {}
  const [, language, country] = /^([a-z]+)(?:-\w+)?_([A-Z]+)/.exec(readRegion()) ?? [], name = `${language}_${country}.UTF-8`
  return existsSync(`/usr/share/locale/${name}`) ? { LANG: name } : { LC_CTYPE: "UTF-8" }
}

export function spawnPty(command: string[], { cwd, cols, rows, env, data, exit }: PtyOptions): Subprocess {
  const child = spawn(command, {
    cwd, env: { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Comet", ...locale(process.env), ...env },
    terminal: {
      cols, rows,
      // Copy incoming bytes because Bun may reuse the underlying PTY read buffer across `data` callbacks.
      data: (_, bytes) => { if (bytes.byteLength) data(new Uint8Array(bytes)) },
      // The PTY closes before Bun has the exit code.
      exit: () => void child.exited.then(() => exit(exitOf(child))),
    },
  })
  return child
}
