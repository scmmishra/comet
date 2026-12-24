import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { CORE_ROOT } from "./core-files"

export const commandFolder = () => join(homedir(), ".local", "bin")

export function bundledCommand(coreRoot = CORE_ROOT): string | undefined {
  const resources = coreRoot.match(/^(.*\.app\/Contents\/Resources)\/core$/)?.[1]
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
