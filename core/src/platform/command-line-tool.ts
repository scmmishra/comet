import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const commandFolder = () => join(homedir(), ".local", "bin")

export function bundledCommand(coreFolder = resolve(import.meta.dir, "..")): string | undefined {
  const resources = coreFolder.match(/^(.*\.app\/Contents\/Resources)\/core\/core\/src$/)?.[1]
  return resources ? join(resources, "bin", "comet") : undefined
}

export function linkCommand(command: string, folder = commandFolder()): boolean {
  const link = join(folder, "comet")
  const found = lstatSync(link, { throwIfNoEntry: false })
  if (found && !(found.isSymbolicLink() && !existsSync(link))) return false
  mkdirSync(folder, { recursive: true })
  if (found) unlinkSync(link)
  symlinkSync(command, link)
  return true
}
