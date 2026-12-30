import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { rename, rm, rmdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { instanceHome, readJsonFile } from "../../platform/data-files"
import { execOutput } from "../../platform/environment"
import { errorMessage } from "../../platform/errors"
import { git } from "./git"

export interface Removable { readonly root: string; readonly main: string }

const OWN_NAME = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
// Each removed worktree waits in a folder of its own until its files are deleted, beside a record of where it was.
const removedHome = () => join(instanceHome(), "removed-worktrees")
const recordIn = (folder: string) => join(folder, "worktree.json"), filesIn = (folder: string) => join(folder, "files")

// macOS renames a folder with a volume mounted inside it, and then cannot unmount the volume.
async function holdsVolume(root: string): Promise<boolean> {
  const plain = (text: string) => text.normalize("NFC").toLowerCase(), { code, stdout } = await execOutput(["mount"])
  return code !== 0 || plain(stdout).includes(plain(`${root}/`))
}

/** Moves a worktree away in one step, and returns the folder it is in. Returns nothing if it cannot move, such as to another volume. */
export async function moveAway(worktree: Removable): Promise<string | undefined> {
  const folder = join(removedHome(), crypto.randomUUID())
  if (await holdsVolume(worktree.root).catch(() => true)) return undefined
  try {
    mkdirSync(folder, { recursive: true })
    // Not through a temporary file: a crash would leave it in a folder with no record, which no start cleans up.
    writeFileSync(recordIn(folder), JSON.stringify(worktree))
    await rename(worktree.root, filesIn(folder))
    return folder
  } catch {
    // Never recursive: the files may be here if a network volume moved them and still reported an error.
    try { rmSync(recordIn(folder), { force: true }); rmdirSync(folder) } catch {}
    return undefined
  }
}

/** Takes a worktree whose folder is gone off Git's list. Without `--force`, Git keeps a changed worktree someone has made there since. */
export const forgetWorktree = ({ root, main }: Removable) => git(main, ["worktree", "remove", root]).then(() => undefined, () => undefined)

export async function deleteMoved(folder: string) {
  // A volume can be mounted in the worktree just before the rename, too late for the check there. Its files are not the worktree's.
  if (existsSync(filesIn(folder)) && (await holdsVolume(filesIn(realpathSync(folder))))) throw new Error("Comet cannot rule out a volume that is mounted inside.")
  // The record goes last. Without it, the next start would not know the folder as one to delete.
  await rm(filesIn(folder), { recursive: true, force: true })
  await rm(folder, { recursive: true, force: true })
}

/** The removals an earlier core did not finish. Read them before this core removes a worktree, so its own are not among them. */
export function unfinishedRemovals(): string[] {
  try { return readdirSync(removedHome(), { withFileTypes: true }).filter((e) => e.isDirectory() && OWN_NAME.test(e.name)).map((e) => join(removedHome(), e.name)) } catch { return [] }
}
function readRecord(folder: string): Removable | undefined {
  const record = readJsonFile<Partial<Removable>>(recordIn(folder)), { root, main } = record ?? {}
  return typeof root === "string" && typeof main === "string" && isAbsolute(root) && isAbsolute(main) ? { root, main } : undefined
}
export async function finishRemovals(folders: readonly string[]) {
  for (const folder of folders) {
    // Another core may have finished this one since, and a link must never lead the delete elsewhere.
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue
    if (!existsSync(recordIn(folder))) { await rmdir(folder).catch(() => undefined); continue }
    const worktree = readRecord(folder)
    if (worktree && existsSync(filesIn(folder)) && !existsSync(worktree.root)) await forgetWorktree(worktree)
    await deleteMoved(folder).catch((error) => console.error(`Comet could not delete the removed worktree in ${folder}: ${errorMessage(error)}`))
  }
}
