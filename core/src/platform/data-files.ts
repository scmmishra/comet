import { createHash } from "node:crypto"
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"

/** Comet's own folder, `~/.comet`. COMET_HOME moves it, for tests. */
export const cometHome = () => process.env.COMET_HOME ?? join(homedir(), ".comet")

/**
 * Where one running Comet keeps what only it may write: its window and its plugin builds. Settings,
 * commands and plugins stay in `~/.comet` for every Comet. A dev Comet sets COMET_INSTANCE to `dev` and
 * keeps its own in `~/.comet/dev`, so it runs beside the installed Comet without overwriting its tabs.
 */
export const instanceHome = () => (process.env.COMET_INSTANCE ? join(cometHome(), process.env.COMET_INSTANCE) : cometHome())

/** The running Comet's name: `dev` for a dev Comet, else `main`. */
export const instanceName = () => process.env.COMET_INSTANCE ?? "main"

/**
 * Where Comet keeps one kind of data for a project: `~/.comet/<kind>/<folder>-<hash>.json`, as Rune
 * names its space files. The hash keeps two checkouts with the same folder name apart.
 */
export function projectDataPath(kind: string, dir: string): string {
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 8)
  return join(cometHome(), kind, `${basename(dir)}-${hash}.json`)
}

/** Unique per-process/per-write temp filename so concurrent callers (e.g. GUI + CLI) never collide on `${path}.tmp`. */
const tempPath = (path: string) => `${path}.${process.pid}.${crypto.randomUUID()}.tmp`

/** Writes through a temporary file, so a crash mid-write never leaves a broken file. */
export function writeJsonFile(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = tempPath(path)
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2))
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/** Writes JSON asynchronously through a unique temporary file, so frequent saves do not block the event loop. */
export async function writeJsonFileAsync(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = tempPath(path)
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2))
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Stat fingerprint of `path` (or `"missing"` when absent), for cheap config-cache validation. */
export function fileStamp(path: string): string {
  const info = statSync(path, { throwIfNoEntry: false })
  return info ? `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` : "missing"
}

/** Recursively freezes a plain JSON-like value so cached objects cannot be mutated by callers. */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return value
}
