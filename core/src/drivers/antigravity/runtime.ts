import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs"
import { join, sep } from "node:path"
import { spawn, which } from "../../platform/environment"
import { explainEnd, run, type Process } from "../../platform/process"
import { isNewer } from "../../platform/versions"
import { antigravityHome, APP_DATA, EXECUTABLE, geminiHome, installedVersions, runtimeFolder } from "./home"
import { MIN_VERSION } from "./release"
import { BROWSER_COMMAND } from "./sign-in-link"
import { linkUserConfig } from "./user-config"

/** What to do when Antigravity is not installed, as the app shows it after its own "Antigravity is not installed". */
export const INSTALL_PROBLEM = "Install it to use the models of your Google account."
/** What to do when only the ACP server an earlier Comet installed is there. */
const SERVER_PROBLEM = "Comet now runs Google's Antigravity CLI, not the server it installed before. Install the CLI to go on."
/** What to do when the only `agy` is the user's own on the PATH, at a version older than Comet runs. */
const tooOldProblem = (version: string) => `The agy on your PATH is version ${version}, and Comet runs ${MIN_VERSION} or newer. Update it, or install Comet's own.`
/** What to do when Antigravity is not signed in, as the app shows it after its own "Antigravity is not signed in". */
export const SIGN_IN_PROBLEM = "Sign in with your Google account to use its models."

/** What to do when Comet finds no `agy` it runs, as the app shows it after its own "Antigravity is not installed". */
export function missingProblem(): string {
  const old = tooOldOnPath()
  if (old) return tooOldProblem(old)
  return onlyServerInstalled() ? SERVER_PROBLEM : INSTALL_PROBLEM
}

/** Starts Antigravity in a folder, with its log in `log` if given. It throws a sentence the user reads when Antigravity is not installed. */
export function launchAntigravity(dir: string, log?: string): Process {
  const runtime = resolveRuntime()
  if (!runtime) throw new Error(`Antigravity is not installed. ${missingProblem()}`)
  return launch(runtime, dir, log)
}

/**
 * Variables that would sign the agent in some other way than the user's Google account, or move its
 * files or its sign-in, as T3 Code removes them. AGY_ACP_FORCE_FILE_STORAGE would keep the sign-in in a
 * file, not in the keychain Comet reads. BROWSER is replaced by Comet's helper.
 */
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

/** The name the user's own `agy` has on the PATH. */
const PATH_COMMAND = "agy"
/**
 * How long a CLI has to print its version, as in T3 Code. It answers in well under a second, and
 * `inspect` waits for it before Settings shows the agent.
 */
const VERSION_TIMEOUT_MS = 5_000
/** What `agy --version` prints, after T3 Code. */
const VERSION_OUTPUT = /^v?(\d+\.\d+\.\d+)$/

/** The `agy` CLI Comet runs, with its version when Comet knows it. */
export interface Runtime {
  readonly command: string
  readonly version?: string
  /** Set for Comet's own install, which Comet updates. */
  readonly own?: true
}

/** What a build of an `agy` on the PATH said its version is: a version, null for none, or absent while Comet asks. */
interface Asked {
  version?: string | null
  readonly done: Promise<void>
}

/** Each build of an `agy` on the PATH that Comet asked its version, by its path, its file and when it changed. */
const asked = new Map<string, Asked>()

/**
 * The `agy` CLI Comet runs, after T3 Code. COMET_ANTIGRAVITY comes first, by path or by name on the PATH.
 * Then comes the user's own `agy` on the PATH, once it said it is a version Comet runs, then the newest
 * one Comet installed. Last comes an `agy` on the PATH whose version Comet does not know yet, since its
 * start still fails one that cannot serve. A build of it Comet has not asked is asked now, in the background.
 * It is never the Antigravity app, which serves no ACP.
 */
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

/**
 * Asks the user's `agy` on the PATH its version, once for each build of it, and waits for the answer. A
 * start reads only what Comet already knows, since asking takes a process.
 */
export async function askPathRuntime() {
  const found = onPath()
  if (found) await ask(found).done
}

/** The first `agy` on the PATH, unless it is Comet's own install, and the key of its build. */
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

/** What a build said its version is, asking it once. */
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

/** The version of the user's `agy` on the PATH, when it said one older than Comet runs. */
export function tooOldOnPath(): string | undefined {
  const found = onPath()
  const said = found && ask(found).version
  return said && isNewer(MIN_VERSION, said) ? said : undefined
}

/** Whether Comet once installed Google's ACP server, which it no longer runs, and has no CLI in its place. */
export const onlyServerInstalled = () => !resolveRuntime() && installedVersions().some((installed) => isNewer(MIN_VERSION, installed))

/** What a program prints for `--version`. Empty when it does not run or fails. */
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

/**
 * Starts the CLI's ACP server in a folder, on Comet's own Gemini folder, with the user's global setup linked
 * into it. With `log`, it writes its log to that file. If it ends, the error says how and what it printed on stderr.
 */
export function launch(runtime: Runtime, dir: string, log?: string): Process {
  mkdirSync(geminiHome(), { recursive: true, mode: 0o700 })
  linkUserConfig()
  const command = [runtime.command, "acp", "--gemini-dir", geminiHome(), "--app-data-dir", APP_DATA, ...(log ? ["--log-file", log] : [])]
  return explainEnd(run(command, { cwd: dir, env: environment() }), "Antigravity")
}

/**
 * The variables the CLI starts with, on top of the core's. A variable set to undefined is removed. Every run
 * of the CLI takes them. Comet updates its own install, and the user updates their own `agy`, so a run
 * Comet starts must not replace the program. agy 1.5.15 did not update itself in ACP mode, but its
 * interactive CLI did, unless AGY_CLI_DISABLE_AUTO_UPDATE was set. So every run sets it.
 */
export function environment(): Record<string, string | undefined> {
  return { ...Object.fromEntries(REMOVED.map((name) => [name, undefined])), BROWSER: BROWSER_COMMAND, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }
}
