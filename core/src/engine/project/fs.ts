import type { FsEntry } from "@comet/protocol"
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { errorMessage } from "../../platform/errors"
import { clientPath, isFile } from "./files"
import { isProjectFolder } from "./project-path"

export interface FolderListing {
  readonly path: string
  readonly parent?: string
  readonly home: string
  readonly entries: readonly FsEntry[]
  readonly error?: string
}

// A client on another machine picks a folder from this list, since it cannot open a dialog on the core's disk.
export async function listFolders(rawPath?: string, includeHidden = false): Promise<FolderListing> {
  const home = homedir()
  const dir = !rawPath?.trim() || rawPath === "~" ? home : rawPath.startsWith("~/") ? join(home, rawPath.slice(2)) : resolve(rawPath)
  const up = dirname(dir), parent = up !== dir ? { parent: up } : {}
  let found
  try { found = await readdir(dir, { withFileTypes: true }) } catch (error) { return { path: dir, ...parent, home, entries: [], error: errorMessage(error) } }
  const entries: FsEntry[] = []
  for (const entry of found) {
    const hidden = entry.name.startsWith(".")
    if (hidden && !includeHidden) continue
    const path = join(dir, entry.name)
    const folder = entry.isDirectory() || (entry.isSymbolicLink() && (await stat(path).then((s) => s.isDirectory()).catch(() => false)))
    if (!folder) continue
    // A folder this user cannot read must not fail the whole listing.
    const git = await stat(join(path, ".git")).then(() => true, () => false)
    entries.push({ name: entry.name, path, ...(git ? { git: true } : {}), ...(hidden ? { hidden: true } : {}) })
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.name.localeCompare(b.name))
  return { path: dir, ...parent, home, entries }
}

export function checkFileExists(path: string, project?: string): boolean {
  const file = clientPath(path, project && isProjectFolder(project) ? project : undefined)
  return file !== undefined && isFile(file)
}
