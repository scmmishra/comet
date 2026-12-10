import type { BunPlugin } from "bun"
import { access, mkdir, readFile, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { instanceHome, writeJsonFileAsync } from "../platform/data-files"

let packagesPromise: Promise<Record<string, string>> | undefined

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

/** Takes Solid's browser build: under Bun, `solid-js` resolves to its server build, which has no reactivity. */
function solidJsx(packages: Record<string, string>): BunPlugin {
  return {
    name: "comet-solid-jsx",
    setup(build) {
      build.onResolve({ filter: /^(solid-js|@comet\/plugin)/ }, (args) => (packages[args.path] ? { path: packages[args.path] } : undefined))
      build.onLoad({ filter: /\.tsx$/ }, async (args) => {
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

interface Built {
  readonly plugin: string
  readonly bun: string
  readonly read: Readonly<Record<string, { readonly size: number; readonly mtimeMs: number }>>
  readonly wrote: readonly string[]
}

const inFlight = new Map<string, Promise<string>>()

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
    publicPath: `${outdir}/`,
    metafile: true,
    throw: false,
  })
  if (!result.success) throw new Error(`Comet could not build the plugin ${name}: ${result.logs.map(String).join("\n")}`)
  const read = [...Object.keys(result.metafile!.inputs).map((path) => resolve(path)), import.meta.path]
  const wrote = result.outputs.map((output) => output.path)
  const stamped = await Promise.all(read.map(async (path) => [path, await stamp(path)] as const))
  await writeJsonFileAsync(builtFile, { plugin, bun: Bun.version, read: Object.fromEntries(stamped), wrote } satisfies Built)
  return bundle
}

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
