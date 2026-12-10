import type { BunPlugin } from "bun"
import { access, mkdir, readFile, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { instanceHome, writeJsonFileAsync } from "../platform/data-files"

let packagesPromise: Promise<Record<string, string>> | undefined

/** Resolves packages lazily only when building a plugin, avoiding top-level I/O on cached startups. */
function getPackages(): Promise<Record<string, string>> {
  return (packagesPromise ??= (async () => {
    const solid = dirname(Bun.resolveSync("solid-js/package.json", import.meta.dir))
    const pluginPackage = dirname(Bun.resolveSync("@comet/plugin/package.json", import.meta.dir))
    const pluginExports = ((await Bun.file(join(pluginPackage, "package.json")).json()) as { exports: Record<string, string> }).exports
    return {
      "solid-js": join(solid, "dist/solid.js"),
      "solid-js/store": join(solid, "store/dist/store.js"),
      "solid-js/universal": join(solid, "universal/dist/universal.js"),
      ...Object.fromEntries(Object.entries(pluginExports).map(([path, file]) => [join("@comet/plugin", path), join(pluginPackage, file)])),
    }
  })())
}

/**
 * Builds a plugin into one file a worker can load. Solid's JSX compiles against Comet's UI renderer,
 * not the DOM, so the plugin builds data the app draws. The bundle takes Solid's browser build: under
 * Bun, `solid-js` resolves to its server build, which has no reactivity, and the plugin, Solid and the
 * renderer must share one copy of it.
 */
function solidJsx(packages: Record<string, string>): BunPlugin {
  return {
    name: "comet-solid-jsx",
    setup(build) {
      build.onResolve({ filter: /^(solid-js|@comet\/plugin)/ }, (args) => (packages[args.path] ? { path: packages[args.path] } : undefined))
      build.onLoad({ filter: /\.tsx$/ }, async (args) => {
        // Babel takes about 100 ms to import. A launch that reuses every plugin's bundle never needs it.
        const [{ transformAsync }, { default: solid }] = await Promise.all([import("@babel/core"), import("babel-preset-solid")])
        const result = await transformAsync(await Bun.file(args.path).text(), {
          filename: args.path,
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ["typescript", "jsx"] },
          presets: [[solid, { generate: "universal", moduleName: "@comet/plugin/renderer" }]],
        })
        return { contents: result?.code ?? "", loader: "ts" }
      })
    },
  }
}

/**
 * What a bundle was built from and what it wrote: the plugin's module, the Bun that built it, each file the
 * build read, with its size and when it last changed, and each file it wrote. Comet's own files count among
 * those read, such as this one and the renderer, so a new Comet builds again.
 */
interface Built {
  readonly plugin: string
  readonly bun: string
  readonly read: Readonly<Record<string, { readonly size: number; readonly mtimeMs: number }>>
  readonly wrote: readonly string[]
}

const inFlight = new Map<string, Promise<string>>()

/**
 * Bundles the plugin whose module is at `plugin` into `<name>.js` for a worker, and returns the bundle's path.
 * A bundle whose files have not changed since it was built is used again, so a launch builds nothing.
 * Concurrent builds of the same plugin output are serialized.
 */
export function bundlePlugin(name: string, plugin: string): Promise<string> {
  const outdir = join(instanceHome(), "cache", "plugins")
  const key = `${outdir}\0${name}`
  const previous = inFlight.get(key)
  const next = (previous ? previous.catch(() => undefined) : Promise.resolve())
    .then(() => buildPlugin(outdir, name, plugin))
    .finally(() => {
      if (inFlight.get(key) === next) inFlight.delete(key)
    })
  inFlight.set(key, next)
  return next
}

async function buildPlugin(outdir: string, name: string, plugin: string): Promise<string> {
  await mkdir(outdir, { recursive: true })
  const builtFile = join(outdir, `${name}.built.json`)
  const bundle = join(outdir, `${name}.js`)
  if (await isCurrent(builtFile, plugin)) return bundle
  // The bundle starts from a small module that hands the plugin to the host, so both share one renderer.
  const entry = join(outdir, `${name}.entry.ts`)
  const [, packages] = await Promise.all([
    Bun.write(entry, `import { startHost } from "@comet/plugin/host"\nimport plugin from ${JSON.stringify(plugin)}\nstartHost(plugin)\n`),
    getPackages(),
  ])
  const result = await Bun.build({
    entrypoints: [entry],
    outdir,
    naming: `${name}.js`,
    target: "bun",
    conditions: ["browser"],
    plugins: [solidJsx(packages)],
    // A file the plugin imports, such as an SVG for an item's image, is copied beside the bundle. The
    // import names it by its full path, since the app reads it from there.
    publicPath: `${outdir}/`,
    metafile: true,
    // Bun.build throws "Bundle failed" by default, which names neither the plugin nor the reason.
    throw: false,
  })
  if (!result.success) throw new Error(`Comet could not build the plugin ${name}: ${result.logs.map(String).join("\n")}`)
  // The metafile names inputs from the working folder. This file shapes every bundle without being one of them.
  const read = [...Object.keys(result.metafile!.inputs).map((path) => resolve(path)), import.meta.path]
  const wrote = result.outputs.map((output) => output.path)
  const stamped = await Promise.all(read.map(async (path) => [path, await stamp(path)] as const))
  await writeJsonFileAsync(builtFile, { plugin, bun: Bun.version, read: Object.fromEntries(stamped), wrote } satisfies Built)
  return bundle
}

/** Whether the bundle `builtFile` describes was built from `plugin`, by this Bun, from files that have not changed since. */
async function isCurrent(builtFile: string, plugin: string): Promise<boolean> {
  let built: Built
  try {
    built = JSON.parse(await readFile(builtFile, "utf8")) as Built
  } catch {
    return false
  }
  if (built.plugin !== plugin || built.bun !== Bun.version) return false
  try {
    await Promise.all([
      ...built.wrote.map((file) => access(file)),
      ...Object.entries(built.read).map(async ([path, was]) => {
        const now = await stamp(path)
        if (now.size !== was.size || now.mtimeMs !== was.mtimeMs) throw new Error("stale")
      }),
    ])
    return true
  } catch {
    return false
  }
}

async function stamp(path: string) {
  const { size, mtimeMs } = await stat(path)
  return { size, mtimeMs }
}
