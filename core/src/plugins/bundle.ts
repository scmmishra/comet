import type { BunPlugin } from "bun"
import { mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { CORE_PROGRAM, PLUGIN_PACKAGE } from "../platform/core-files"
import { instanceHome, readJsonFile, writeJsonFileAsync } from "../platform/data-files"

type Built = { readonly plugin: string; readonly bun: string; readonly read: Readonly<Record<string, readonly [number, number]>>; readonly wrote: readonly string[] }
let packagesPromise: Promise<Record<string, string>> | undefined
const inFlight = new Map<string, Promise<string>>()
const fileMeta = async (p: string): Promise<readonly [number, number]> => { const { size, mtimeMs } = await Bun.file(p).stat(); return [size, mtimeMs] }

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
  const outdir = join(instanceHome(), "cache", "plugins"), key = `${outdir}\0${name}`
  const next = (inFlight.get(key)?.catch(() => undefined) ?? Promise.resolve()).then(() => buildPlugin(outdir, name, plugin)).finally(() => { if (inFlight.get(key) === next) inFlight.delete(key) })
  inFlight.set(key, next)
  return next
}

async function buildPlugin(outdir: string, name: string, plugin: string): Promise<string> {
  await mkdir(outdir, { recursive: true })
  const builtFile = join(outdir, `${name}.built.json`), bundle = join(outdir, `${name}.js`)
  if (await isCurrent(builtFile, plugin)) return bundle
  const entry = join(outdir, `${name}.entry.ts`)
  const [, packages] = await Promise.all([Bun.write(entry, `import { startHost } from "@comet/plugin/host"\nimport plugin from ${JSON.stringify(plugin)}\nstartHost(plugin)\n`), getPackages()])
  const result = await Bun.build({ entrypoints: [entry], outdir, naming: `${name}.js`, target: "bun", conditions: ["browser"], plugins: [solidJsx(packages)], publicPath: `${outdir}/`, metafile: true, throw: false })
  if (!result.success) throw new Error(`Comet could not build the plugin ${name}: ${result.logs.map(String).join("\n")}`)
  // This module decides how a plugin builds. A compiled core carries it in its program file.
  const builder = Bun.isStandaloneExecutable ? CORE_PROGRAM : import.meta.path
  const stamped = await Promise.all([...Object.keys(result.metafile!.inputs).map((p) => resolve(p)), builder].map(async (p) => [p, await fileMeta(p)] as const))
  await writeJsonFileAsync(builtFile, { plugin, bun: Bun.version, read: Object.fromEntries(stamped), wrote: result.outputs.map((o) => o.path) } satisfies Built)
  return bundle
}

async function isCurrent(builtFile: string, plugin: string): Promise<boolean> {
  const built = readJsonFile<Built>(builtFile)
  if (!built || built.plugin !== plugin || built.bun !== Bun.version) return false
  return Promise.all([...built.wrote.map(async (f) => { if (!(await Bun.file(f).exists())) throw 0 }), ...Object.entries(built.read).map(async ([p, [s0, m0]]) => { const [s, m] = await fileMeta(p); if (s !== s0 || m !== m0) throw 0 })]).then(() => true, () => false)
}
