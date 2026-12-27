import type { BunPlugin } from "bun"
import { mkdir, readdir, realpath } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { CORE_PROGRAM, PLUGIN_PACKAGE } from "../platform/core-files"
import { instanceHome, readJsonFile, writeJsonFileAsync } from "../platform/data-files"

type Built = { readonly plugin: string; readonly bun: string; readonly read: Readonly<Record<string, readonly [number, number]>>; readonly wrote: readonly string[] }
let packagesPromise: Promise<Record<string, string>> | undefined
const inFlight = new Map<string, Promise<string>>()
// A file that is gone has a stamp of its own, so a package.json that comes later counts as a change.
const fileMeta = (p: string): Promise<readonly [number, number]> => Bun.file(p).stat().then(({ size, mtimeMs }) => [size, mtimeMs] as const, () => [-1, -1] as const)
const buildFolder = () => join(instanceHome(), "cache", "plugins"), builtFile = (outdir: string, name: string) => join(outdir, `${name}.built.json`)

const getPackages = (): Promise<Record<string, string>> => (packagesPromise ??= (async () => {
  const solid = dirname(Bun.resolveSync("solid-js/package.json", PLUGIN_PACKAGE))
  const exports = ((await Bun.file(join(PLUGIN_PACKAGE, "package.json")).json()) as { exports: Record<string, string> }).exports
  return { "solid-js": join(solid, "dist/solid.js"), "solid-js/store": join(solid, "store/dist/store.js"), "solid-js/universal": join(solid, "universal/dist/universal.js"), ...Object.fromEntries(Object.entries(exports).map(([p, f]) => [join("@comet/plugin", p), join(PLUGIN_PACKAGE, f)])) }
})())

/** Takes Solid's browser build: under Bun, `solid-js` resolves to its server build, which has no reactivity. */
const solidJsx = (packages: Record<string, string>): BunPlugin => ({
  name: "comet-solid-jsx",
  setup(build) {
    build.onResolve({ filter: /^(solid-js|@comet\/plugin)/ }, (a) => (packages[a.path] ? { path: packages[a.path] } : undefined))
    build.onLoad({ filter: /\.tsx$/ }, async (a) => {
      const [{ transformAsync }, { default: solid }] = await Promise.all([import("@babel/core"), import("babel-preset-solid")])
      const res = await transformAsync(await Bun.file(a.path).text(), { filename: a.path, babelrc: false, configFile: false, parserOpts: { plugins: ["typescript", "jsx"] }, presets: [[solid, { generate: "universal", moduleName: "@comet/plugin/renderer" }]] })
      return { contents: res?.code ?? "", loader: "ts" }
    })
  },
})

export function bundlePlugin(name: string, plugin: string): Promise<string> {
  const outdir = buildFolder(), key = `${outdir}\0${name}`
  const next = (inFlight.get(key)?.catch(() => undefined) ?? Promise.resolve()).then(() => buildPlugin(outdir, name, plugin)).finally(() => { if (inFlight.get(key) === next) inFlight.delete(key) })
  inFlight.set(key, next)
  return next
}

async function buildPlugin(outdir: string, name: string, plugin: string): Promise<string> {
  await mkdir(outdir, { recursive: true })
  const bundle = join(outdir, `${name}.js`)
  if (await isBuilt(name, plugin)) return bundle
  const entry = join(outdir, `${name}.entry.ts`)
  const [, packages] = await Promise.all([Bun.write(entry, `import { startHost } from "@comet/plugin/host"\nimport plugin from ${JSON.stringify(plugin)}\nstartHost(plugin)\n`), getPackages()])
  const result = await Bun.build({ entrypoints: [entry], outdir, naming: `${name}.js`, target: "bun", conditions: ["browser"], plugins: [solidJsx(packages)], publicPath: `${outdir}/`, metafile: true, throw: false })
  if (!result.success) throw new Error(`Comet could not build the plugin ${name}: ${result.logs.map(String).join("\n")}`)
  // This module decides how a plugin builds. A compiled core carries it in its program file.
  const builder = Bun.isStandaloneExecutable ? CORE_PROGRAM : import.meta.path
  const stamped = await Promise.all([...Object.keys(result.metafile!.inputs).map((p) => resolve(p)), join(dirname(plugin), "package.json"), builder].map(async (p) => [p, await fileMeta(p)] as const))
  await writeJsonFileAsync(builtFile(outdir, name), { plugin: await realpath(plugin), bun: Bun.version, read: Object.fromEntries(stamped), wrote: result.outputs.map((o) => o.path) } satisfies Built)
  return bundle
}

/** Says whether the last build of a plugin is of its files as they are now. */
export async function isBuilt(name: string, plugin: string): Promise<boolean> {
  const built = readJsonFile<Built>(builtFile(buildFolder(), name))
  if (!built || built.bun !== Bun.version || built.plugin !== (await realpath(plugin).catch(() => undefined))) return false
  return Promise.all([...built.wrote.map(async (f) => { if (!(await Bun.file(f).exists())) throw 0 }), ...Object.entries(built.read).map(async ([p, [s0, m0]]) => { const [s, m] = await fileMeta(p); if (s !== s0 || m !== m0) throw 0 })]).then(() => true, () => false)
}

const filesIn = async (dir: string): Promise<string[]> => (await Promise.all((await readdir(dir, { withFileTypes: true }).catch(() => [])).map((e) => { const path = join(dir, e.name); return e.name.startsWith(".") ? [] : e.isDirectory() && e.name !== "node_modules" ? filesIn(path) : [path] }))).flat()
/** Names a plugin's own files as they are now. A failed build leaves no record of what it read, so this stands in for one. */
export async function folderStamp(folder: string): Promise<string> {
  const files = (await filesIn(await realpath(folder).catch(() => folder))).sort()
  return JSON.stringify(await Promise.all(files.map(async (p) => [p, await fileMeta(p)])))
}
