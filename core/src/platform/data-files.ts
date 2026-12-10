import { createHash } from "node:crypto"
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"

export const cometHome = () => process.env.COMET_HOME ?? join(homedir(), ".comet")

export const instanceHome = () => (process.env.COMET_INSTANCE ? join(cometHome(), process.env.COMET_INSTANCE) : cometHome())

export const instanceName = () => process.env.COMET_INSTANCE ?? "main"

export function projectDataPath(kind: string, dir: string): string {
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 8)
  return join(cometHome(), kind, `${basename(dir)}-${hash}.json`)
}

const tempPath = (path: string) => `${path}.${process.pid}.${crypto.randomUUID()}.tmp`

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

export function fileStamp(path: string): string {
  const info = statSync(path, { throwIfNoEntry: false })
  return info ? `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` : "missing"
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return value
}
