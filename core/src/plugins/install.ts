import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs"
import { access, lstat, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { basename, join, relative, resolve } from "node:path"
import { PLUGIN_NAME } from "@comet/protocol"
import { cometHome, writeJsonFileAsync } from "../platform/data-files"
import { spawn } from "../platform/environment"
import { forgetPlugin } from "./config"
import { forgetPluginSettings } from "./settings"
import { checkPlugin, readManifest, type Manifest } from "./manifest"

export type PluginKind = "installed" | "linked" | "local"

export interface PluginInfo {
  readonly name: string
  readonly kind: PluginKind
  readonly package?: string
  readonly source?: string
  readonly manifest?: Manifest
  readonly error?: string
}

const pluginsFolder = () => join(cometHome(), "plugins")
export const packagesFolder = () => join(cometHome(), "packages")
const modulesFolder = () => join(packagesFolder(), "node_modules")
const packageFile = () => join(packagesFolder(), "package.json")

const UPDATE_CHECK_TIMEOUT_MS = 15_000

const dependencies = (): Record<string, string> => (existsSync(packageFile()) ? (JSON.parse(readFileSync(packageFile(), "utf8")).dependencies ?? {}) : {})

async function dependenciesAsync(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(packageFile(), "utf8")).dependencies ?? {}
  } catch {
    return {}
  }
}

async function bun(args: readonly string[]) {
  await makePackagesFolderAsync()
  // Bun saves a folder source relative to its cwd and misreads it through a symlink (/var, /tmp), so run Bun from the real path.
  const run = spawn([process.execPath, ...args], { cwd: await realpath(packagesFolder()), stdout: "pipe", stderr: "pipe" })
  const [stderr, code] = await Promise.all([new Response(run.stderr).text(), run.exited])
  if (code === 0) return
  const gone = stderr.match(/Could not find folder "[^"]*" for dependency "([^"]+)"/)?.[1]
  const plugin = gone && listPlugins().find((found) => packageOf(found.name) === gone)
  if (plugin) throw new Error(`The folder ${plugin.name} was installed from is gone, so Bun cannot install anything. Remove ${plugin.name} with \`comet plugin remove ${plugin.name}\`, then install it again from where it is now.`)
  const missing = stderr.match(/GET https:\/\/registry\.npmjs\.org\/(\S+) - 404/)?.[1]
  if (missing) throw new Error(`${decodeURIComponent(missing)} is not on npm. Check its name, or install it from github:owner/repo, a git URL or a folder.`)
  throw new Error(stderr.trim().split("\n").filter((line) => line.startsWith("error:")).join("\n") || stderr.trim() || `bun ${args[0]} failed.`)
}

async function makePackagesFolderAsync() {
  await mkdir(packagesFolder(), { recursive: true })
  try {
    await access(packageFile())
  } catch {
    await writeJsonFileAsync(packageFile(), { private: true, dependencies: {} })
  }
}

function packageOf(name: string): string | undefined {
  const link = join(pluginsFolder(), name)
  if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined
  const target = resolve(pluginsFolder(), readlinkSync(link))
  const path = relative(modulesFolder(), target)
  return path.startsWith("..") ? undefined : path
}

function info(name: string, deps: Readonly<Record<string, string>> = dependencies()): PluginInfo {
  const folder = join(pluginsFolder(), name)
  const linked = lstatSync(folder).isSymbolicLink()
  const pkg = packageOf(name)
  const kind: PluginKind = pkg ? "installed" : linked ? "linked" : "local"
  const spec = pkg ? deps[pkg] : undefined
  const source = pkg ? (spec && isRange(spec) ? pkg : spec) : linked ? resolve(pluginsFolder(), readlinkSync(folder)) : undefined
  const found = { name, kind, ...(pkg ? { package: pkg } : {}), ...(source ? { source } : {}) }
  if (!existsSync(folder)) return { ...found, error: `${name} links to ${source}, which is gone.` }
  try {
    const manifest = checkPlugin(folder, name)
    return { ...found, ...(manifest ? { manifest } : {}) }
  } catch (error) {
    return { ...found, error: (error as Error).message }
  }
}

export function findPlugin(named: string): PluginInfo {
  const plugins = listPlugins()
  const found = plugins.find((plugin) => plugin.name === named) ?? plugins.find((plugin) => plugin.package === named)
  if (found) return found
  const known = plugins.map((plugin) => (plugin.package ? `${plugin.name} (${plugin.package})` : plugin.name))
  throw new Error(`No plugin named ${named} is installed. ${known.length ? `There are: ${known.join(", ")}.` : "There are none."}`)
}

export function listPlugins(): PluginInfo[] {
  if (!existsSync(pluginsFolder())) return []
  const deps = dependencies()
  return readdirSync(pluginsFolder())
    .filter((name) => PLUGIN_NAME.test(name))
    .sort()
    .map((name) => info(name, deps))
}

function checkFree(name: string) {
  if (!PLUGIN_NAME.test(name)) throw new Error(`${name} is not a plugin name. A name is lowercase letters, digits, - and _.`)
  if (lstatSync(join(pluginsFolder(), name), { throwIfNoEntry: false })) throw new Error(`A plugin named ${name} is already in ${pluginsFolder()}.`)
}

async function withRollback<T>(change: () => Promise<T>): Promise<T> {
  await makePackagesFolderAsync()
  const kept = new Map<string, Buffer>()
  for (const file of ["package.json", "bun.lock"]) {
    const contents = await readFile(join(packagesFolder(), file)).catch(() => undefined)
    if (contents) kept.set(file, contents)
  }
  try {
    return await change()
  } catch (error) {
    await rm(join(packagesFolder(), "bun.lock"), { force: true })
    for (const [file, contents] of kept) await writeFile(join(packagesFolder(), file), contents)
    // Bun leaves unlisted packages in node_modules, so the packages install again from its cache.
    await rm(modulesFolder(), { recursive: true, force: true })
    await bun(["install", "--ignore-scripts"])
    throw error
  }
}

export async function addPlugin(source: string): Promise<PluginInfo> {
  // A source starting with - would read as a flag.
  if (!source.trim() || source.trim().startsWith("-")) throw new Error(`${JSON.stringify(source)} is not a plugin source.`)
  const resolved = await realpath(source).catch(() => source)
  return withRollback(async () => {
    const before = await dependenciesAsync()
    await bun(["add", "--ignore-scripts", resolved])
    const after = await dependenciesAsync()
    const pkg = Object.keys(after).find((name) => before[name] !== after[name])
    if (!pkg) {
      const npmName = source.replace(/(.)@[^/]*$/, "$1")
      const installed = listPlugins().find((plugin) => plugin.package === npmName || (plugin.source !== undefined && [source, resolved].includes(plugin.source)))
      throw new Error(installed ? `${installed.name} is installed from ${source} already. Run \`comet plugin update ${installed.name}\` for a newer version.` : `Installing ${source} changed nothing.`)
    }
    const folder = join(modulesFolder(), pkg)
    const manifest = readManifest(folder)
    if (!manifest) throw new Error(`${pkg} is not a Comet plugin: its package.json has no comet field.`)
    if (!manifest.api) throw new Error(`${pkg} does not say which plugin API it needs: its comet field has no api range.`)
    checkFree(manifest.name)
    checkPlugin(folder, manifest.name)
    await mkdir(pluginsFolder(), { recursive: true })
    await symlink(folder, join(pluginsFolder(), manifest.name))
    return info(manifest.name, after)
  })
}

export function linkPlugin(folder: string): PluginInfo {
  const target = resolve(folder)
  if (!["index.tsx", "index.ts"].some((entry) => existsSync(join(target, entry)))) throw new Error(`${target} has no index.tsx or index.ts.`)
  const name = readManifest(target)?.name ?? basename(target)
  checkFree(name)
  checkPlugin(target, name)
  mkdirSync(pluginsFolder(), { recursive: true })
  symlinkSync(target, join(pluginsFolder(), name))
  return info(name)
}

export async function removePlugin(name: string, { purge = false } = {}) {
  const link = join(pluginsFolder(), name)
  const stat = await lstat(link).catch(() => undefined)
  if (!stat) throw new Error(`No plugin named ${name} is in ${pluginsFolder()}.`)
  if (!stat.isSymbolicLink()) throw new Error(`Comet did not install ${name}, so it leaves ${link} alone. Delete the folder yourself to remove it.`)
  const pkg = packageOf(name)
  await unlink(link)
  if (pkg) await bun(["remove", pkg])
  forgetPlugin(name)
  if (purge) forgetPluginSettings(name)
}

const isRange = (spec: string) => /^(?:[\^~]|[<>]=?|=)?\s*\d|^\*$|^latest$/.test(spec.trim())

async function runCommandOutput(
  command: string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string | undefined> },
  timeoutMs: number,
): Promise<string | undefined> {
  const run = spawn(command, { ...options, stdout: "pipe", stderr: "ignore" })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      run.kill()
    } catch {
    }
  }, timeoutMs)
  timer.unref()
  try {
    const [output, code] = await Promise.all([new Response(run.stdout).text(), run.exited])
    return !timedOut && code === 0 ? output : undefined
  } finally {
    clearTimeout(timer)
  }
}

export async function availableUpdate(plugin: PluginInfo): Promise<string | undefined> {
  const pkg = plugin.package
  const deps = pkg ? await dependenciesAsync() : undefined
  const spec = pkg && deps?.[pkg]
  const installed = plugin.manifest?.version
  if (!pkg || !spec) return undefined
  if (isRange(spec)) {
    const output = await runCommandOutput([process.execPath, "info", pkg, "versions", "--json"], { cwd: await realpath(packagesFolder()) }, UPDATE_CHECK_TIMEOUT_MS)
    if (output === undefined) return undefined
    const fitting = (JSON.parse(output) as string[]).filter((version) => Bun.semver.satisfies(version, spec)).sort(Bun.semver.order)
    const newest = fitting.at(-1)
    return newest && installed && Bun.semver.order(newest, installed) > 0 ? newest : undefined
  }
  if (spec.startsWith("github:") || spec.startsWith("git+")) {
    const lock = await readFile(join(packagesFolder(), "bun.lock"), "utf8").catch(() => "")
    const pinned = lock.match(new RegExp(`"${pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}@[^"#]*#([0-9a-f]+)"`))?.[1]
    const [where, ref] = spec.split("#")
    const url = where!.startsWith("github:") ? `https://github.com/${where!.slice("github:".length)}.git` : where!.slice("git+".length)
    const output = await runCommandOutput(["git", "ls-remote", url, ref ?? "HEAD"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, UPDATE_CHECK_TIMEOUT_MS)
    const newest = output !== undefined ? output.split(/\s/)[0] : undefined
    return pinned && newest && !newest.startsWith(pinned) ? newest.slice(0, 7) : undefined
  }
  if (spec.startsWith("/")) {
    const now = readManifest(spec)?.version
    return now && now !== installed ? now : undefined
  }
  return undefined
}

export interface Updated {
  readonly name: string
  readonly from?: string
  readonly to?: string
}

export async function updatePlugins(names?: readonly string[]): Promise<Updated[]> {
  const installed = listPlugins().filter((plugin) => plugin.kind === "installed")
  const named = names?.map(findPlugin) ?? []
  const local = named.filter((plugin) => plugin.kind !== "installed").map((plugin) => plugin.name)
  if (local.length) throw new Error(`Comet did not install ${local.join(", ")}, so it cannot update ${local.length === 1 ? "it" : "them"}.`)
  const chosen = names ? installed.filter((plugin) => named.some((found) => found.name === plugin.name)) : installed
  if (chosen.length === 0) return []
  await withRollback(async () => {
    await bun(["update", "--ignore-scripts", ...chosen.map((plugin) => packageOf(plugin.name)!)])
    for (const plugin of chosen) checkPlugin(join(modulesFolder(), packageOf(plugin.name)!), plugin.name)
  })
  return chosen.map((plugin) => {
    const now = info(plugin.name).manifest?.version
    return { name: plugin.name, ...(plugin.manifest?.version ? { from: plugin.manifest.version } : {}), ...(now ? { to: now } : {}) }
  })
}
