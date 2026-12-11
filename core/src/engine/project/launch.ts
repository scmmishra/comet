import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { cometHome } from "../../platform/data-files"
import { isProjectFolder, notAFolder } from "./project-path"

// The id comes from a comet:// link any web page can open, so it may only name a file directly in the launch folder.
const LAUNCH_ID = /^[A-Za-z0-9-]{1,64}$/

export interface LaunchPrompt {
  readonly dir: string
  readonly prompt?: string
  readonly error?: string
}

// `bin/comet` leaves the prompt in a file and names it in the link. The prompt is read once, then the file goes.
export function consumeLaunch(dir: string, id: string, launchDir = join(cometHome(), "launch")): LaunchPrompt {
  if (!isProjectFolder(dir)) return { dir, error: notAFolder(dir).message }
  if (!LAUNCH_ID.test(id)) return { dir }
  const file = join(launchDir, `${id}.txt`)
  let text: string
  try { text = readFileSync(file, "utf8") } catch { return { dir } }
  try { rmSync(file, { force: true }) } catch {}
  const prompt = text.trim()
  return { dir, ...(prompt ? { prompt } : {}) }
}
