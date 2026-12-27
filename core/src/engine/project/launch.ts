import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { cometHome } from "../../platform/data-files"
import { cannotOpen, isProjectFolder } from "./project-path"

// The id comes from a comet:// link any web page can open, so it may only name a file directly in the launch folder.
const LAUNCH_ID = /^[A-Za-z0-9-]{1,64}$/

export interface LaunchPrompt {
  readonly dir: string
  readonly prompt?: string
  readonly error?: string
}

/**
 * Any web page can open a comet:// link, so the `comet` command keeps the prompt out of it. The prompt goes in a file only this user can write.
 * The installed Comet takes the link, so the file goes in its folder, not in the COMET_HOME of the terminal the command runs in.
 */
export function saveLaunchPrompt(prompt: string, launchDir = join(homedir(), ".comet", "launch")): string {
  const id = crypto.randomUUID()
  mkdirSync(launchDir, { recursive: true })
  writeFileSync(join(launchDir, `${id}.txt`), prompt, { mode: 0o600 })
  return id
}

// The prompt is read once, then the file goes.
export function consumeLaunch(dir: string, id: string, launchDir = join(cometHome(), "launch")): LaunchPrompt {
  if (!isProjectFolder(dir)) return { dir, error: cannotOpen(dir).message }
  if (!LAUNCH_ID.test(id)) return { dir }
  const file = join(launchDir, `${id}.txt`)
  let text: string
  try { text = readFileSync(file, "utf8") } catch { return { dir } }
  try { rmSync(file, { force: true }) } catch {}
  const prompt = text.trim()
  return { dir, ...(prompt ? { prompt } : {}) }
}
