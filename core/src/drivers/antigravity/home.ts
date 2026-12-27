import { existsSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cometHome, instanceHome } from "../../platform/data-files"
import { isNewer } from "../../platform/versions"

const INSTALLED_MARKER = ".installed", VERSION = /^\d+\.\d+\.\d+$/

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
