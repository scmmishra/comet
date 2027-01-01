import type { AgentVersion, PlanUsage, UsageWindow } from "@comet/protocol"
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, sep } from "node:path"
import type { DriverReading } from "../../engine/driver"
import { clampPercent, makePlanUsage, UsagePoller } from "../../engine/usage"
import { untilAborted, whenAborted, withTimeout } from "../../platform/abort"
import { parseJson } from "../../platform/data-files"
import { execOutput, which } from "../../platform/environment"
import { errorMessage } from "../../platform/errors"
import { RpcError } from "../../platform/json-rpc"
import { explainEnd, run, type Process } from "../../platform/process"
import { isRecord } from "../../platform/text"
import { isNewer } from "../../platform/versions"
import { removeSessionFiles } from "./brain"
import { antigravityHome, APP_DATA, EXECUTABLE, geminiHome, installedVersions, markInstalled, MIN_VERSION, runtimeFolder, serverTemp, versionFolders } from "./home"
import { choices, modelOption } from "./models"
import { CANCELLED } from "./permissions"
import { AcpConnection, StartTimeout, type ConfigOption, type ConnectOptions } from "./protocol"

export { MIN_VERSION }
export const INSTALL_PROBLEM = "Install it to use the models of your Google account."
export const SIGN_IN_PROBLEM = "Sign in with your Google account to use its models."
export const RELEASE_PLATFORM = "darwin-arm64"
const BROWSER_PREFIX = "COMET_ANTIGRAVITY_SIGN_IN "
// BROWSER may list commands split at colons, so this has none. It exits 0 on a closed stderr so agy never opens a browser itself.
export const BROWSER_COMMAND = `'/bin/sh' '-c' 'trap "" PIPE; echo "${BROWSER_PREFIX}$1" >&2; exit 0' 'sh' '%s'`

const USAGE_VERSION = "1.5.22", DOWNLOAD_IDLE_MS = 60_000, VERSION_OUTPUT = /^v?(\d+\.\d+\.\d+)$/
const WINDOWS: Record<string, string> = { "5h": "Session", weekly: "This week" }, ORDER = Object.keys(WINDOWS)
const failInstall = (msg: string) => new Error(`${msg} Nothing was installed.`)
const tooOldUsage = (v?: string) => `Plan usage needs agy ${USAGE_VERSION} or newer${v ? `, and this one is ${v}` : ""}.`
const archiveUrl = (v: string) => new RegExp(`^https://storage\\.googleapis\\.com/antigravity-public/antigravity-cli/${v.replaceAll(".", "\\.")}-\\d+/darwin-arm/cli_mac_arm64\\.tar\\.gz$`)
// AGY_ACP_FORCE_FILE_STORAGE keeps the sign-in in a file, not in the keychain Comet reads.
const REMOVED = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH", "GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE"]
// MCP configs stay unlinked, so agy reaches MCP servers only through Comet's gateway. agy loads skills itself.
const LINKS: readonly (readonly [string, string])[] = [["AGENTS.md", "AGENTS.md"], ["GEMINI.md", "GEMINI.md"], ["config/skills.json", "config/skills.json"], ["config/skills", "config/skills"], [`${APP_DATA}/skills`, "antigravity-cli/skills"]]

export interface Runtime { readonly command: string; readonly version?: string; readonly own?: true }
export interface Release { readonly version: string; readonly url: string; readonly sha512: string }
export interface LearnOptions {
  readonly connect: ConnectOptions; readonly cwd: string
  readonly learn: (options: readonly ConfigOption[], opened: boolean) => void; readonly learnModes: (modes: readonly string[]) => void
}
export interface SignInOptions extends LearnOptions {
  readonly open: (link: string) => void; readonly hint: (message: string) => void; readonly signal: AbortSignal; readonly timeoutMs?: number; readonly hintMs?: number
}
const asked = new Map<string, { version?: string | null; readonly done: Promise<void> }>()

// Ask only whether the item exists, never for the token, so the keychain shows no prompt.
export async function hasSignIn(): Promise<boolean> {
  try { return (await execOutput(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity"])).code === 0 } catch { return false }
}

export function linkUserConfig(userGemini = join(homedir(), ".gemini"), home = geminiHome()) {
  for (const [link, target] of LINKS) {
    try {
      const dst = join(home, link), src = join(userGemini, target), present = lstatSync(dst, { throwIfNoEntry: false })
      if (present?.isSymbolicLink()) { if (existsSync(src) && readlinkSync(dst) === src) continue; unlinkSync(dst) }
      else if (present?.isFile() && present.size === 0) unlinkSync(dst)
      else if (present?.isDirectory()) rmdirSync(dst)
      else if (present) continue
      if (!existsSync(src)) continue
      mkdirSync(dirname(dst), { recursive: true }); symlinkSync(src, dst)
    } catch {}
  }
  try { const mcp = join(home, "config/mcp_config.json"); if (lstatSync(mcp, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(mcp) === join(userGemini, "config/mcp_config.json")) unlinkSync(mcp) } catch {}
}

export const missingProblem = () => {
  const old = tooOldOnPath()
  if (old) return `The agy on your PATH is version ${old}, and Comet runs ${MIN_VERSION} or newer. Update it, or install Comet's own.`
  return onlyServerInstalled() ? "Comet now runs Google's Antigravity CLI, not the server it installed before. Install the CLI to go on." : INSTALL_PROBLEM
}
export function launchAntigravity(dir: string, log?: string): Process {
  const runtime = resolveRuntime()
  if (!runtime) throw new Error(`Antigravity is not installed. ${missingProblem()}`)
  return launch(runtime, dir, log)
}
export function resolveRuntime(): Runtime | undefined {
  const override = process.env.COMET_ANTIGRAVITY
  if (override) {
    const path = override.includes("/") ? override : which(override)
    if (!path) return undefined
    try { accessSync(path, constants.X_OK); return { command: path } } catch { return undefined }
  }
  const found = onPath(), said = found && ask(found).version
  if (found && said && !isNewer(MIN_VERSION, said)) return { command: found.command, version: said }
  const version = installedVersions().find((v) => !isNewer(MIN_VERSION, v))
  return version ? { command: join(runtimeFolder(version), EXECUTABLE), version, own: true } : found && !said ? { command: found.command } : undefined
}
export async function askPathRuntime() { const found = onPath(); if (found) await ask(found).done }
export const tooOldOnPath = (): string | undefined => { const f = onPath(), s = f && ask(f).version; return s && isNewer(MIN_VERSION, s) ? s : undefined }
export const onlyServerInstalled = () => !resolveRuntime() && installedVersions().some((v) => isNewer(MIN_VERSION, v))
export const environment = (): Record<string, string | undefined> => ({ ...Object.fromEntries(REMOVED.map((n) => [n, undefined])), BROWSER: BROWSER_COMMAND, AGY_CLI_DISABLE_AUTO_UPDATE: "true" })
export async function programVersion(program: string): Promise<string> {
  try { const { code, stdout } = await execOutput([program, "--version"], { timeout: 5_000, env: environment() }); return code === 0 ? stdout.trim() : "" } catch { return "" }
}
export function launch(runtime: Runtime, dir: string, log?: string): Process {
  mkdirSync(geminiHome(), { recursive: true, mode: 0o700 }); linkUserConfig()
  return explainEnd(run([runtime.command, "acp", "--gemini-dir", geminiHome(), "--app-data-dir", APP_DATA, ...(log ? ["--log-file", log] : [])], { cwd: dir, env: environment() }), "Antigravity")
}
function onPath(): { readonly command: string; readonly build: string } | undefined {
  const command = which("agy")
  if (!command) return undefined
  try {
    const real = realpathSync(command)
    if (real.startsWith(`${antigravityHome()}${sep}`)) return undefined
    const { ino, size, mtimeMs } = statSync(real)
    return { command, build: `${real}:${ino}:${size}:${mtimeMs}` }
  } catch { return undefined }
}
function ask({ command, build }: { readonly command: string; readonly build: string }) {
  let entry = asked.get(build)
  if (!entry) asked.set(build, (entry = { done: programVersion(command).then((out) => { entry!.version = VERSION_OUTPUT.exec(out)?.[1] ?? null }) }))
  return entry
}

export function signInLink(line: string): string | undefined {
  const text = line.trimEnd(), link = text.startsWith(BROWSER_PREFIX) ? text.slice(BROWSER_PREFIX.length) : undefined
  if (!link || link.length > 16_384 || /\s/.test(link) || !URL.canParse(link)) return undefined
  const url = new URL(link), one = (k: string) => (url.searchParams.getAll(k).length === 1 ? url.searchParams.get(k)! : undefined)
  const state = one("state"), port = Number(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(one("redirect_uri") ?? "")?.[1])
  const ok = `${url.origin}${url.pathname}` === "https://accounts.google.com/o/oauth2/v2/auth" && !url.username && !url.password && !url.hash && one("response_type") === "code" && !!state && state.length <= 512 && port >= 1024 && port <= 65_535
  return ok ? link : undefined
}
// Reads the account's models in a session of its own, until `stopped` rejects. agy writes to the session's files until it exits, so they go only after that.
export async function learnModels(process: Process, options: LearnOptions, stray: (line: string) => void, stopped: Promise<never>) {
  let sessionId: string | undefined
  const learned = (async () => {
    const connection = await AcpConnection.open(process, {
      update: ({ update }) => { if (update.sessionUpdate === "config_option_update") options.learn(update.configOptions, false) },
      permission: async () => CANCELLED, closed: () => {}, stray,
    }, options.connect)
    const setup = await connection.newSession({ cwd: options.cwd, mcpServers: [] }).catch((e: unknown) => {
      throw e instanceof RpcError && e.code === -32603 && !e.message.includes("SUBSCRIPTION_REQUIRED") ? new Error("Antigravity signed you in, but could not load your account's models. Start sign-in again.") : e
    })
    sessionId = setup.sessionId
    const configOptions = setup.configOptions ?? []
    options.learn(configOptions, true)
    if (setup.modes?.availableModes) options.learnModes(setup.modes.availableModes.map((m) => m.id))
    const model = modelOption(configOptions), current = model?.currentValue
    const others = setup.sessionId && model && typeof current === "string" ? choices(model).map((c) => c.value).filter((v) => v !== current) : []
    if (others.length) for (const value of [...others, current as string]) { const u = await connection.setConfigOption(setup.sessionId!, model!.id, value).catch(() => undefined); if (u) options.learn(u, false) }
  })()
  learned.catch(() => undefined)
  try { await Promise.race([learned, stopped]) }
  finally { process.close(); if (sessionId) await process.exited.then(() => removeSessionFiles(sessionId!)).catch(() => undefined) }
}
export async function signInWithGoogle(process: Process, options: SignInOptions) {
  let opened = false
  const hint = setTimeout(() => options.hint("Still waiting for Google after 30 seconds. Check this Mac's network connection."), options.hintMs ?? 30_000)
  const stray = (line: string) => { const link = signInLink(line); if (!link || opened) return; opened = true; clearTimeout(hint); options.open(link) }
  try {
    // Google sign-in waits up to signInWithGoogle's overall timeout for the user to finish browser auth.
    await learnModels(process, { ...options, connect: { ...options.connect, interactiveAuth: true }, learn: (found, fresh) => { clearTimeout(hint); options.learn(found, fresh) } }, stray,
      withTimeout(whenAborted(options.signal), options.timeoutMs ?? 5 * 60_000, () => new Error("Google sign-in timed out. Start sign-in again.")))
  } catch (error) {
    if (error instanceof StartTimeout) throw new Error(`${error.message} Start sign-in again.`)
    if (errorMessage(error).includes("SUBSCRIPTION_REQUIRED")) throw new Error("This Google account has no plan that includes Antigravity.")
    throw error instanceof RpcError && /access_denied|denied access|cancelled/i.test(error.message) ? new Error("Google sign-in was not approved. Start sign-in again.") : error
  } finally { clearTimeout(hint) }
}

export function parseRelease(manifest: unknown): Release | undefined {
  if (!isRecord(manifest)) return undefined
  const { version, url, sha512 } = manifest
  if (typeof version !== "string" || typeof url !== "string" || typeof sha512 !== "string") return undefined
  return /^\d+\.\d+\.\d+$/.test(version) && !isNewer(MIN_VERSION, version) && archiveUrl(version).test(url) && /^[a-f0-9]{128}$/i.test(sha512) ? { version, url, sha512: sha512.toLowerCase() } : undefined
}
interface LookupOptions { readonly signal?: AbortSignal; readonly fetcher?: (url: string, init: RequestInit) => Promise<Response> }
export async function latestRelease({ signal, fetcher = fetch }: LookupOptions = {}): Promise<Release> {
  const response = await fetcher("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json", { signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]) }).catch(() => undefined)
  signal?.throwIfAborted()
  const release = response?.ok ? parseRelease(await response.json().catch(() => undefined)) : undefined
  if (!release) throw new Error("Comet could not read the newest Antigravity release from Google. Check the network connection, then try again.")
  return release
}
export async function checkForUpdate(installed: string, updatable: boolean, options: LookupOptions = {}): Promise<AgentVersion> {
  const latest = await latestRelease(options).then((r) => r.version, () => undefined)
  return { installed, ...(latest ? { latest } : {}), updateAvailable: !!latest && isNewer(latest, installed), updatable }
}
export async function installRuntime({ signal = new AbortController().signal, release, download = fetchTo }: { readonly signal?: AbortSignal; readonly release?: Release; readonly download?: (url: string, path: string, signal: AbortSignal) => Promise<void> } = {}) {
  if (`${process.platform}-${process.arch}` !== RELEASE_PLATFORM) throw new Error("Comet installs Antigravity only on a Mac with Apple silicon.")
  const chosen = release ?? (await latestRelease({ signal }))
  mkdirSync(antigravityHome(), { recursive: true })
  const archive = join(antigravityHome(), `download-${crypto.randomUUID()}.tar.gz`), folder = runtimeFolder(chosen.version)
  let replacing = false
  try {
    await download(chosen.url, archive, signal)
    const hash = new Bun.CryptoHasher("sha512")
    for await (const chunk of Bun.file(archive).stream()) hash.update(chunk)
    if (hash.digest("hex") !== chosen.sha512) throw failInstall("The Antigravity download failed its SHA-512 check.")
    const members = (await tar(["-tvzf", archive])).trim().split("\n"), names = (await tar(["-tzf", archive])).trim()
    if (members.length !== 1 || !members[0]!.startsWith("-") || names !== EXECUTABLE) throw failInstall("The Antigravity download holds other files than the CLI.")
    signal.throwIfAborted(); replacing = true
    await rm(folder, { recursive: true, force: true }); mkdirSync(folder, { recursive: true })
    await tar(["-xzf", archive, "-C", folder, EXECUTABLE])
    const program = join(folder, EXECUTABLE); chmodSync(program, 0o755)
    const reported = await programVersion(program)
    if (!reported) throw failInstall("The downloaded Antigravity CLI did not start on this Mac.")
    if (reported !== chosen.version) throw failInstall(`The Antigravity download says it is version ${reported}, not ${chosen.version}.`)
    markInstalled(chosen.version)
  } catch (error) { if (replacing) await rm(folder, { recursive: true, force: true }); throw error } finally { await rm(archive, { force: true }) }
  await Promise.all([...versionFolders().filter((v) => v !== chosen.version).map((v) => rm(runtimeFolder(v), { recursive: true, force: true })), rm(serverTemp(), { recursive: true, force: true })])
}
export async function fetchTo(url: string, path: string, signal: AbortSignal, fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const idle = new AbortController(), stalled = `The Antigravity download stopped: no data came from Google for ${DOWNLOAD_IDLE_MS / 1000} seconds. Check the network connection, then try again.`
  // A fetch body may ignore its signal, so every wait races the stop and idle timeout.
  const wait = <T>(p: Promise<T>) => withTimeout(untilAborted(p, signal), DOWNLOAD_IDLE_MS, () => { idle.abort(); return failInstall(stalled) })
  const file = Bun.file(path).writer()
  let response: Response | undefined
  try {
    response = await wait(fetcher(url, { signal: AbortSignal.any([signal, idle.signal]) }))
    if (!response.ok) throw failInstall(`The Antigravity download failed with HTTP ${response.status}.`)
    const reader = response.body?.getReader()
    while (reader) { const { done, value } = await wait(reader.read()); if (done) break; file.write(value) }
  } catch (error) {
    if (signal.aborted || response?.ok === false) throw error
    throw new Error(`${idle.signal.aborted ? stalled : "Comet could not download Antigravity from Google. Check the network connection and any proxy settings, then try again."} Nothing was installed.`, { cause: error })
  } finally { await file.end() }
}
async function tar(args: string[]) {
  const { code, stdout, stderr } = await execOutput(["/usr/bin/tar", ...args])
  if (code !== 0) throw new Error(`Comet could not extract the Antigravity download. ${stderr.trim() || "Nothing was installed."}`)
  return stdout
}

const STOP_BACKOFF_MS = 15 * 60_000
const runtimeKey = (r: Runtime | undefined) => (r ? `${r.command}\0${r.version ?? ""}` : "")

interface UsageBucket { readonly id: string; readonly name?: string; readonly window?: string; readonly remaining_fraction?: number; readonly reset_time?: string }
interface Reading { readonly usage: PlanUsage | undefined; readonly problem?: string; readonly stop?: true }
export class Usage {
  private readonly poller: UsagePoller<Reading>
  private stoppedUntil = 0
  private stoppedRuntime?: string
  private gen = 0
  constructor(private readonly publish: (reading: DriverReading) => void) {
    this.poller = new UsagePoller(async () => {
      const gen = this.gen
      const read = await readUsage()
      if (gen === this.gen && read?.stop) {
        this.stoppedUntil = Date.now() + STOP_BACKOFF_MS
        this.stoppedRuntime = runtimeKey(resolveRuntime())
      }
      return read ?? (this.poller.current?.usage ? this.poller.current : { usage: undefined, problem: "agy could not read your plan usage." })
    }, (r) => publish({ usage: r.usage, usageProblem: r.problem }), 60_000)
  }
  refresh = () => {
    if (this.stoppedUntil > 0) {
      if (this.stoppedUntil === Number.POSITIVE_INFINITY) return Promise.resolve()
      const current = runtimeKey(resolveRuntime())
      if (Date.now() < this.stoppedUntil && current === this.stoppedRuntime) return Promise.resolve()
      const changed = current !== this.stoppedRuntime
      this.stoppedUntil = 0
      this.stoppedRuntime = undefined
      if (changed) this.poller.clear()
    }
    return this.poller.refresh()
  }
  reset() { this.gen++; this.stoppedUntil = 0; this.stoppedRuntime = undefined }
  stop() { this.stoppedUntil = Number.POSITIVE_INFINITY; this.stoppedRuntime = undefined; this.clear() }
  clear() {
    this.gen++
    const hadValue = this.poller.current !== undefined
    this.poller.clear()
    if (hadValue) this.publish({ usage: undefined, usageProblem: undefined })
  }
}
async function readUsage(): Promise<Reading | undefined> {
  const runtime = resolveRuntime()
  if (!runtime) return { usage: undefined }
  if (runtime.version && isNewer(USAGE_VERSION, runtime.version)) return { usage: undefined, problem: tooOldUsage(runtime.version), stop: true }
  try {
    const { code, stdout, stderr } = await execOutput([runtime.command, "usage", "--json"], { cwd: homedir(), timeout: 30_000, env: environment() })
    if (code === 0) return usageFromOutput(stdout)
    return /please sign in/i.test(stderr) ? { usage: undefined, problem: "Sign in to Antigravity to see your plan usage.", stop: true } : /unexpected argument "usage"/.test(stderr) ? { usage: undefined, problem: tooOldUsage(), stop: true } : undefined
  } catch { return undefined }
}
const rank = (b: UsageBucket) => { const i = ORDER.indexOf(b.window ?? ""); return i < 0 ? ORDER.length : i }
export function usageFromOutput(output: string): Reading | undefined {
  const parsed = parseJson<{ status?: string; command?: { name?: string; data?: { groups?: readonly { name?: string; buckets?: readonly UsageBucket[] }[] } } }>(output)
  const groups = parsed?.command?.data?.groups
  if (parsed?.status !== "SUCCESS" || parsed.command?.name !== "usage" || !Array.isArray(groups)) return undefined
  const windows: UsageWindow[] = groups.flatMap((g) => [...(g.buckets ?? [])].sort((a, b) => rank(a) - rank(b)).flatMap((b) => {
    if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) return []
    const win = WINDOWS[b.window ?? ""] ?? (b.name?.trim() || "Usage"), resetsAt = Date.parse(b.reset_time ?? "")
    return [{ id: b.id, label: g.name?.trim() ? `${g.name.trim()} · ${win}` : win, percent: clampPercent((1 - b.remaining_fraction) * 100), ...(resetsAt > 0 ? { resetsAt: new Date(resetsAt).toISOString() } : {}) }]
  }))
  return { usage: makePlanUsage(windows) }
}
