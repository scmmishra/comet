import { PLUGIN_NAME } from "@comet/protocol"
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync } from "node:fs"
import { access, lstat, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { basename, join, relative, resolve } from "node:path"
import { cometHome, readJsonFile, writeFileAtomic, writeJsonFileAsync } from "../platform/data-files"
import { execOutput } from "../platform/environment"
import { forgetPlugin, requirePluginName } from "./config"
import { checkPlugin, readManifest, type Manifest } from "./manifest"
import { forgetPluginSettings } from "./settings"

export type PluginKind = "installed" | "linked" | "local"
export interface PluginInfo { readonly name: string; readonly kind: PluginKind; readonly package?: string; readonly source?: string; readonly manifest?: Manifest; readonly error?: string }
export interface Updated { readonly name: string; readonly from?: string; readonly to?: string }

const pluginsFolder = () => join(cometHome(), "plugins"), pluginPath = (name: string) => join(pluginsFolder(), name)
export const packagesFolder = () => join(cometHome(), "packages")
// Bun writes bun.lock before an update has passed its checks, and not at all when it only copies a folder again. So Comet marks each update itself.
export const UPDATE_STAMP = "updated"
const modulesFolder = () => join(packagesFolder(), "node_modules"), packageFile = () => join(packagesFolder(), "package.json")
const modulesBefore = () => join(packagesFolder(), "node_modules.before")
// On macOS, -c clones where the disk can. Other systems' cp has no -c. Bun's fs.cp cuts file times to whole milliseconds, so builds would look stale.
const COPY_FLAGS = process.platform === "darwin" ? "-cRp" : "-Rp"
const isRange = (spec: string) => /^(?:[\^~]|[<>]=?|=)?\s*\d|^\*$|^latest$/.test(spec.trim())
const dependencies = (): Record<string, string> => readJsonFile<{ dependencies?: Record<string, string> }>(packageFile())?.dependencies ?? {}
const ensurePackages = async () => { await mkdir(packagesFolder(), { recursive: true }); await access(packageFile()).catch(() => writeJsonFileAsync(packageFile(), { private: true, dependencies: {} })) }

async function bun(args: readonly string[]) {
  await ensurePackages()
  // Bun saves a folder source relative to its cwd and misreads it through a symlink (/var, /tmp), so run Bun from the real path.
  const { code, stderr } = await execOutput([process.execPath, ...args], { cwd: await realpath(packagesFolder()) })
  if (code === 0) return
  const gone = stderr.match(/Could not find folder "[^"]*" for dependency "([^"]+)"/)?.[1], plugin = gone && listPlugins().find((p) => p.package === gone)
  if (plugin) throw new Error(`The folder ${plugin.name} was installed from is gone, so Bun cannot install anything. Remove ${plugin.name} with \`comet plugin remove ${plugin.name}\`, then install it again from where it is now.`)
  const missing = stderr.match(/GET https:\/\/registry\.npmjs\.org\/(\S+) - 404/)?.[1]
  if (missing) throw new Error(`${decodeURIComponent(missing)} is not on npm. Check its name, or install it from github:owner/repo, a git URL or a folder.`)
  throw new Error(stderr.trim().split("\n").filter((l) => l.startsWith("error:")).join("\n") || stderr.trim() || `bun ${args[0]} failed.`)
}

function linkTarget(name: string): { readonly linked: boolean; readonly target?: string; readonly pkg?: string } {
  const folder = pluginPath(name)
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) return { linked: false }
  const target = resolve(pluginsFolder(), readlinkSync(folder)), rel = relative(modulesFolder(), target)
  return { linked: true, target, ...(rel.startsWith("..") ? {} : { pkg: rel }) }
}

function info(name: string, deps: Readonly<Record<string, string>> = dependencies()): PluginInfo {
  const folder = pluginPath(name), { linked, target, pkg } = linkTarget(name), spec = pkg ? deps[pkg] : undefined, source = pkg ? (spec && isRange(spec) ? pkg : spec) : target
  const found = { name, kind: (pkg ? "installed" : linked ? "linked" : "local") as PluginKind, ...(pkg ? { package: pkg } : {}), ...(source ? { source } : {}) }
  if (!existsSync(folder)) return { ...found, error: `${name} links to ${source}, which is gone.` }
  try { const manifest = checkPlugin(folder, name); return { ...found, ...(manifest ? { manifest } : {}) } } catch (e) { return { ...found, error: (e as Error).message } }
}

export function listPlugins(): PluginInfo[] {
  if (!existsSync(pluginsFolder())) return []
  const deps = dependencies()
  return readdirSync(pluginsFolder()).filter((n) => PLUGIN_NAME.test(n)).sort().map((n) => info(n, deps))
}
export function findPlugin(named: string): PluginInfo {
  const plugins = listPlugins(), found = plugins.find((p) => p.name === named) ?? plugins.find((p) => p.package === named)
  if (found) return found
  const known = plugins.map((p) => (p.package ? `${p.name} (${p.package})` : p.name))
  throw new Error(`No plugin named ${named} is installed. ${known.length ? `There are: ${known.join(", ")}.` : "There are none."}`)
}
function checkFree(name: string) {
  requirePluginName(name)
  if (lstatSync(pluginPath(name), { throwIfNoEntry: false })) throw new Error(`A plugin named ${name} is already in ${pluginsFolder()}.`)
}
async function withRollback<T>(change: () => Promise<T>): Promise<T> {
  await ensurePackages()
  const kept = new Map<string, Buffer>()
  for (const f of ["package.json", "bun.lock"]) { const c = await readFile(join(packagesFolder(), f)).catch(() => undefined); if (c) kept.set(f, c) }
  // Bun installs a folder as it is now, so only a copy brings back what was there. The copy keeps the times of the files, which say whether a build is still good.
  await rm(modulesBefore(), { recursive: true, force: true })
  if (existsSync(modulesFolder())) { const { code, stderr } = await execOutput(["/bin/cp", COPY_FLAGS, modulesFolder(), modulesBefore()]); if (code !== 0) throw new Error(`Comet could not keep a copy of the installed plugins: ${stderr.trim()}`) }
  try { return await change() } catch (error) {
    await rm(join(packagesFolder(), "bun.lock"), { force: true })
    for (const [f, c] of kept) await writeFile(join(packagesFolder(), f), c)
    await rm(modulesFolder(), { recursive: true, force: true }); if (existsSync(modulesBefore())) await rename(modulesBefore(), modulesFolder())
    throw error
  } finally { await rm(modulesBefore(), { recursive: true, force: true }) }
}

export async function addPlugin(source: string): Promise<PluginInfo> {
  // A source starting with - would read as a flag.
  if (!source.trim() || source.trim().startsWith("-")) throw new Error(`${JSON.stringify(source)} is not a plugin source.`)
  const resolved = await realpath(source).catch(() => source)
  return withRollback(async () => {
    const before = dependencies()
    await bun(["add", "--ignore-scripts", resolved])
    const after = dependencies(), pkg = Object.keys(after).find((n) => before[n] !== after[n])
    if (!pkg) {
      const npmName = source.replace(/(.)@[^/]*$/, "$1"), installed = listPlugins().find((p) => p.package === npmName || (p.source !== undefined && [source, resolved].includes(p.source)))
      throw new Error(installed ? `${installed.name} is installed from ${source} already. Run \`comet plugin update ${installed.name}\` for a newer version.` : `Installing ${source} changed nothing.`)
    }
    const folder = join(modulesFolder(), pkg), manifest = readManifest(folder)
    if (!manifest) throw new Error(`${pkg} is not a Comet plugin: its package.json has no comet field.`)
    if (!manifest.api) throw new Error(`${pkg} does not say which plugin API it needs: its comet field has no api range.`)
    checkFree(manifest.name); checkPlugin(folder, manifest.name)
    await mkdir(pluginsFolder(), { recursive: true }); await symlink(folder, pluginPath(manifest.name))
    return info(manifest.name, after)
  })
}

export function linkPlugin(folder: string): PluginInfo {
  const target = resolve(folder)
  if (!["index.tsx", "index.ts"].some((e) => existsSync(join(target, e)))) throw new Error(`${target} has no index.tsx or index.ts.`)
  const name = readManifest(target)?.name ?? basename(target)
  checkFree(name); checkPlugin(target, name); mkdirSync(pluginsFolder(), { recursive: true }); symlinkSync(target, pluginPath(name))
  return info(name)
}

export async function removePlugin(name: string, { purge = false } = {}) {
  requirePluginName(name)
  const link = pluginPath(name), stat = await lstat(link).catch(() => undefined)
  if (!stat) throw new Error(`No plugin named ${name} is in ${pluginsFolder()}.`)
  if (!stat.isSymbolicLink()) throw new Error(`Comet did not install ${name}, so it leaves ${link} alone. Delete the folder yourself to remove it.`)
  const { pkg } = linkTarget(name)
  await unlink(link); if (pkg) await bun(["remove", pkg])
  forgetPlugin(name); if (purge) forgetPluginSettings(name)
}
export async function availableUpdate(plugin: PluginInfo): Promise<string | undefined> {
  const pkg = plugin.package, spec = pkg ? dependencies()[pkg] : undefined, installed = plugin.manifest?.version
  if (!pkg || !spec) return undefined
  const probe = (cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined> }) => execOutput(cmd, { ...opts, timeout: 15_000 }).then((r) => (!r.timedOut && r.code === 0 ? r.stdout : undefined))
  if (isRange(spec)) {
    const out = await probe([process.execPath, "info", pkg, "versions", "--json"], { cwd: await realpath(packagesFolder()) })
    const newest = out ? (JSON.parse(out) as string[]).filter((v) => Bun.semver.satisfies(v, spec)).sort(Bun.semver.order).at(-1) : undefined
    return newest && installed && Bun.semver.order(newest, installed) > 0 ? newest : undefined
  }
  if (spec.startsWith("github:") || spec.startsWith("git+")) {
    const lock = await readFile(join(packagesFolder(), "bun.lock"), "utf8").catch(() => "")
    const pinned = lock.match(new RegExp(`"${pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}@[^"#]*#([0-9a-f]+)"`))?.[1]
    const [where, ref] = spec.split("#"), url = where!.startsWith("github:") ? `https://github.com/${where!.slice(7)}.git` : where!.slice(4)
    const newest = (await probe(["git", "ls-remote", url, ref ?? "HEAD"], { env: { GIT_TERMINAL_PROMPT: "0" } }))?.split(/\s/)[0]
    return pinned && newest && !newest.startsWith(pinned) ? newest.slice(0, 7) : undefined
  }
  if (spec.startsWith("/")) { const now = readManifest(spec)?.version; return now && now !== installed ? now : undefined }
  return undefined
}
export async function updatePlugins(names?: readonly string[]): Promise<Updated[]> {
  const installed = listPlugins().filter((p) => p.kind === "installed"), named = names?.map(findPlugin) ?? [], local = named.filter((p) => p.kind !== "installed").map((p) => p.name)
  if (local.length) throw new Error(`Comet did not install ${local.join(", ")}, so it cannot update ${local.length === 1 ? "it" : "them"}.`)
  const chosen = names ? installed.filter((p) => named.some((f) => f.name === p.name)) : installed
  if (!chosen.length) return []
  await withRollback(async () => { await bun(["update", "--ignore-scripts", ...chosen.map((p) => p.package!)]); for (const p of chosen) checkPlugin(join(modulesFolder(), p.package!), p.name) })
  writeFileAtomic(join(packagesFolder(), UPDATE_STAMP), new Date().toISOString())
  return chosen.map((p) => { const now = info(p.name).manifest?.version; return { name: p.name, ...(p.manifest?.version ? { from: p.manifest.version } : {}), ...(now ? { to: now } : {}) } })
}
