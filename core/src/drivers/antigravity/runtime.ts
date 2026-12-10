import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs"
import { join, sep } from "node:path"
import { spawn, which } from "../../platform/environment"
import { explainEnd, run, type Process } from "../../platform/process"
import { isNewer } from "../../platform/versions"
import { antigravityHome, APP_DATA, EXECUTABLE, geminiHome, installedVersions, runtimeFolder } from "./home"
import { MIN_VERSION } from "./release"
import { BROWSER_COMMAND } from "./sign-in-link"
import { linkUserConfig } from "./user-config"

export const INSTALL_PROBLEM = "Install it to use the models of your Google account."
const SERVER_PROBLEM = "Comet now runs Google's Antigravity CLI, not the server it installed before. Install the CLI to go on."
const tooOldProblem = (version: string) => `The agy on your PATH is version ${version}, and Comet runs ${MIN_VERSION} or newer. Update it, or install Comet's own.`
export const SIGN_IN_PROBLEM = "Sign in with your Google account to use its models."

export function missingProblem(): string {
  const old = tooOldOnPath()
  if (old) return tooOldProblem(old)
  return onlyServerInstalled() ? SERVER_PROBLEM : INSTALL_PROBLEM
}

export function launchAntigravity(dir: string, log?: string): Process {
  const runtime = resolveRuntime()
  if (!runtime) throw new Error(`Antigravity is not installed. ${missingProblem()}`)
  return launch(runtime, dir, log)
}

// AGY_ACP_FORCE_FILE_STORAGE keeps the sign-in in a file, not in the keychain Comet reads.
const REMOVED = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
]

const PATH_COMMAND = "agy"
const VERSION_TIMEOUT_MS = 5_000
const VERSION_OUTPUT = /^v?(\d+\.\d+\.\d+)$/

export interface Runtime {
  readonly command: string
  readonly version?: string
  readonly own?: true
}

interface Asked {
  version?: string | null
  readonly done: Promise<void>
}

const asked = new Map<string, Asked>()

export function resolveRuntime(): Runtime | undefined {
  const override = process.env.COMET_ANTIGRAVITY
  if (override) {
    const path = override.includes("/") ? override : which(override)
    return path && executable(path) ? { command: path } : undefined
  }
  const found = onPath()
  const said = found && ask(found).version
  if (found && said && !isNewer(MIN_VERSION, said)) return { command: found.command, version: said }
  const version = installedVersions().find((installed) => !isNewer(MIN_VERSION, installed))
  if (version) return { command: join(runtimeFolder(version), EXECUTABLE), version, own: true }
  return found && !said ? { command: found.command } : undefined
}

export async function askPathRuntime() {
  const found = onPath()
  if (found) await ask(found).done
}

function onPath(): { readonly command: string; readonly build: string } | undefined {
  const command = which(PATH_COMMAND)
  if (!command) return undefined
  try {
    const real = realpathSync(command)
    if (real.startsWith(`${antigravityHome()}${sep}`)) return undefined
    const { ino, size, mtimeMs } = statSync(real)
    return { command, build: `${real}:${ino}:${size}:${mtimeMs}` }
  } catch {
    return undefined
  }
}

function ask({ command, build }: { readonly command: string; readonly build: string }): Asked {
  const known = asked.get(build)
  if (known) return known
  const entry: Asked = {
    done: programVersion(command).then((output) => {
      entry.version = VERSION_OUTPUT.exec(output)?.[1] ?? null
    }),
  }
  asked.set(build, entry)
  return entry
}

export function tooOldOnPath(): string | undefined {
  const found = onPath()
  const said = found && ask(found).version
  return said && isNewer(MIN_VERSION, said) ? said : undefined
}

export const onlyServerInstalled = () => !resolveRuntime() && installedVersions().some((installed) => isNewer(MIN_VERSION, installed))

export async function programVersion(program: string): Promise<string> {
  try {
    const child = spawn([program, "--version"], { stdout: "pipe", stderr: "ignore", timeout: VERSION_TIMEOUT_MS, env: environment() })
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return code === 0 ? output.trim() : ""
  } catch {
    return ""
  }
}

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function launch(runtime: Runtime, dir: string, log?: string): Process {
  mkdirSync(geminiHome(), { recursive: true, mode: 0o700 })
  linkUserConfig()
  const command = [runtime.command, "acp", "--gemini-dir", geminiHome(), "--app-data-dir", APP_DATA, ...(log ? ["--log-file", log] : [])]
  return explainEnd(run(command, { cwd: dir, env: environment() }), "Antigravity")
}

export function environment(): Record<string, string | undefined> {
  return { ...Object.fromEntries(REMOVED.map((name) => [name, undefined])), BROWSER: BROWSER_COMMAND, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }
}
