import { existsSync, readdirSync, writeFileSync } from "node:fs"
import { realpath, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { cometHome, instanceHome } from "../../platform/data-files"
import { isNewer } from "../../platform/versions"

const INSTALLED_MARKER = ".installed", VERSION = /^\d+\.\d+\.\d+$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOG_SUFFIXES = [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]

export const EXECUTABLE = "antigravity", APP_DATA = "antigravity-acp", MIN_VERSION = "1.5.1"
export const antigravityHome = () => join(cometHome(), "agents", "antigravity")
export const runtimeFolder = (version: string) => join(antigravityHome(), version)
export const markInstalled = (version: string) => writeFileSync(join(runtimeFolder(version), INSTALLED_MARKER), "")
export const isInstalled = (version: string) => existsSync(join(runtimeFolder(version), INSTALLED_MARKER))
export const geminiHome = () => join(antigravityHome(), "home")
export const sessionLog = (sessionId: string) => join(geminiHome(), APP_DATA, "conversations", `${sessionId}.db`)
export const brainFolder = (sessionId: string) => join(geminiHome(), APP_DATA, "brain", sessionId)
export const modelsPath = () => join(antigravityHome(), "models.json")
// An older Comet keeps a list of its own in `commands.json`, and may run beside this one.
export const commandsPath = () => join(antigravityHome(), "shared-commands.json")
export const signInFolder = () => join(antigravityHome(), "sign-in")
// The old ACP server unpacked about 1 GB here per start and a crash left it behind.
export const serverTemp = () => join(instanceHome(), "agents", "antigravity", "tmp")
export const versionFolders = (): string[] => { try { return readdirSync(antigravityHome()).filter((n) => VERSION.test(n)) } catch { return [] } }
export const installedVersions = () => versionFolders().filter(isInstalled).sort((a, b) => (isNewer(a, b) ? -1 : isNewer(b, a) ? 1 : 0))

export async function removeSessionFiles(sessionId: string) {
  if (!UUID.test(sessionId)) return
  const app = await realpath(join(geminiHome(), APP_DATA)).catch(() => undefined)
  if (!app) return
  await Promise.all([...LOG_SUFFIXES.map((s) => `conversations/${sessionId}${s}`), `brain/${sessionId}`, `annotations/${sessionId}.pbtxt`].map(async (name) => {
    // A folder in here may be a link to one of the user's own.
    const folder = await realpath(join(app, dirname(name))).catch(() => undefined)
    if (folder?.startsWith(`${app}/`)) await rm(join(folder, basename(name)), { recursive: true, force: true })
  }))
}
