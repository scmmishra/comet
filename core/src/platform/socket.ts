import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { instanceHome, writeFileAtomic } from "./data-files"

// macOS keeps a socket path in sockaddr_un.sun_path, 104 bytes with the closing NUL.
const MAX_UNIX_SOCKET_BYTES = 103
const DEFAULT_SOCKET_MODE = 0o600
const PROBE_TIMEOUT_MS = 250

export interface CoreMeta {
  readonly pid: number
  readonly socket: string
  readonly version: string
  readonly startedAt: number
}

export class CoreAlreadyRunningError extends Error {}

export const standardSocketPath = () => join(instanceHome(), "run", "core.sock")
// The LaunchAgent runs the core with no COMET_SOCKET, COMET_HOME or COMET_INSTANCE, so its socket ignores them too.
export const serviceSocketPath = (home = homedir()) => join(home, ".comet", "run", "core.sock")
export const defaultSocketPath = () => process.env.COMET_SOCKET || standardSocketPath()
export const coreMetaPath = (socketPath: string) => `${socketPath}.json`

export function socketPathFromArgs(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--socket") return argv[i + 1] || undefined
    if (arg.startsWith("--socket=")) return arg.slice("--socket=".length) || undefined
  }
  return undefined
}

export function probeUnixSocket(socketPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (live: boolean) => { if (settled) return; settled = true; clearTimeout(timer); resolve(live) }
    const timer = setTimeout(() => settle(false), timeoutMs)
    Bun.connect({
      unix: socketPath,
      socket: { open(socket) { socket.end(); settle(true) }, error() { settle(false) }, connectError() { settle(false) }, data() {} },
    }).catch(() => settle(false))
  })
}

export async function prepareSocketPath(socketPath: string): Promise<void> {
  if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_BYTES) {
    throw new Error(`Socket path exceeds macOS ${MAX_UNIX_SOCKET_BYTES}-byte limit: ${socketPath}`)
  }
  const dir = dirname(socketPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // mkdir leaves an existing folder's mode alone. Only Comet's own run folder is tightened, never a shared one like /tmp.
  if (basename(dir) === "run") chmodSync(dir, 0o700)
  let stat
  try { stat = lstatSync(socketPath) } catch { return }
  if (!stat.isSocket()) throw new Error(`Refusing to overwrite non-socket path: ${socketPath}`)
  if (await probeUnixSocket(socketPath)) throw new CoreAlreadyRunningError(`Comet core is already running at ${socketPath}.`)
  rmSync(socketPath, { force: true })
}

export function applySocketMode(socketPath: string): void {
  const raw = process.env.COMET_SOCKET_MODE
  const mode = raw && /^[0-7]{3,4}$/.test(raw) ? Number.parseInt(raw, 8) : DEFAULT_SOCKET_MODE
  chmodSync(socketPath, mode)
}

export function writeCoreMeta(socketPath: string, meta: CoreMeta): void {
  const path = coreMetaPath(socketPath)
  writeFileAtomic(path, JSON.stringify(meta))
  chmodSync(path, 0o600)
}

export function cleanupSocketFiles(socketPath: string): void {
  for (const path of [socketPath, coreMetaPath(socketPath)]) {
    try { rmSync(path, { force: true }) } catch {}
  }
}
