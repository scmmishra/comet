import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { appFolder } from "./core-files"

export const commandFolder = () => join(homedir(), ".local", "bin")

export function bundledCommand(coreRoot?: string): string | undefined {
  const app = appFolder(coreRoot)
  return app ? join(app, "Contents", "Resources", "bin", "comet") : undefined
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
