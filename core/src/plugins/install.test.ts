import { beforeEach, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, until, useTempHome } from "../test-support"
import { pluginsOn, setPluginOn, whereOn } from "./config"
import { addPlugin, availableUpdate, linkPlugin, listPlugins, packagesFolder, removePlugin, updatePlugins } from "./install"
import { hasPluginSettings, savePluginSetting } from "./settings"
import { harness, installPlugin, turnOn } from "./test-plugins"
import { watchInstalls } from "./watch"

beforeEach(() => useTempHome())

const home = () => process.env.COMET_HOME!

function pluginPackage(name: string, version: string, comet: Record<string, unknown> = { name, title: name.toUpperCase(), api: "^0.2.0" }) {
  const folder = join(tempFolder("source"), name)
  mkdirSync(folder)
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: `comet-plugin-${name}`, version, comet }))
  writeFileSync(join(folder, "index.tsx"), `import { definePlugin, Text } from "@comet/plugin"\nexport default definePlugin((comet) => comet.panel("main", { title: "Main", view: () => <Text>hello</Text> }))\n`)
  return folder
}

function withGreeting(folder: string) {
  const dep = join(folder, "..", "greeting")
  mkdirSync(dep)
  writeFileSync(join(dep, "package.json"), JSON.stringify({ name: "greeting", version: "1.0.0", main: "index.js" }))
  writeFileSync(join(dep, "index.js"), `export const greeting = "hello from greeting"\n`)
  const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"))
  writeFileSync(join(folder, "package.json"), JSON.stringify({ ...pkg, dependencies: { greeting: `file:${dep}` } }))
  writeFileSync(join(folder, "index.tsx"), `import { definePlugin, Text } from "@comet/plugin"\nimport { greeting } from "greeting"\nexport default definePlugin((comet) => comet.panel("main", { title: "Main", view: () => <Text>{greeting}</Text> }))\n`)
  return folder
}

function gitPackage(name: string) {
  const folder = pluginPackage(name, "1.0.0")
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: folder, stdout: "ignore", stderr: "ignore" })
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-qm", "1.0.0")
  return {
    folder,
    source: `git+file://${folder}`,
    commit(version: string, comet?: Record<string, unknown>) {
      setVersion(folder, version, comet)
      git("commit", "-qam", version)
    },
  }
}

/** Writes a new file in place of the old: Bun may install files as hard links. */
const setVersion = (folder: string, version: string, comet?: Record<string, unknown>) => {
  const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"))
  writeFileSync(join(folder, "package.json.new"), JSON.stringify({ ...pkg, version, ...(comet ? { comet } : {}) }))
  renameSync(join(folder, "package.json.new"), join(folder, "package.json"))
}

test("installs a plugin from a folder, runs it with its own dependency, updates it and removes it", async () => {
  const source = withGreeting(pluginPackage("hello", "1.0.0"))
  const added = await addPlugin(source)
  expect(added).toMatchObject({ name: "hello", kind: "installed", source: realpathSync(source), manifest: { title: "HELLO", version: "1.0.0" } })
  expect(lstatSync(join(home(), "plugins", "hello")).isSymbolicLink()).toBe(true)
  expect(whereOn("hello")).toEqual({ everywhere: false, projects: [] })

  setPluginOn("hello", true)
  const { plugins, layouts, layout, textOf } = harness()
  await layouts.openPanel("tab-1", "hello.main")
  await until(() => textOf("hello", layout("tab-1")!.panels[0]!.root) === "hello from greeting")
  plugins.stop()

  setVersion(source, "1.1.0")
  writeFileSync(join(source, "index.tsx.new"), readFileSync(join(source, "index.tsx"), "utf8").replace("{greeting}", "{greeting} again"))
  renameSync(join(source, "index.tsx.new"), join(source, "index.tsx"))
  expect(await updatePlugins()).toEqual([{ name: "hello", from: "1.0.0", to: "1.1.0" }])
  const after = harness()
  await after.layouts.openPanel("tab-1", "hello.main")
  await until(() => after.textOf("hello", after.layout("tab-1")!.panels[0]!.root) === "hello from greeting again")
  after.plugins.stop()

  await removePlugin("hello")
  expect(existsSync(join(home(), "plugins", "hello"))).toBe(false)
  expect(existsSync(join(packagesFolder(), "node_modules", "comet-plugin-hello"))).toBe(false)
  expect(pluginsOn("/anywhere")).toEqual([])
}, 60_000)

test("installs from a git repo and updates to its newest commit", async () => {
  const repo = gitPackage("gitty")
  expect(await addPlugin(repo.source)).toMatchObject({ name: "gitty", manifest: { version: "1.0.0" } })
  repo.commit("2.0.0")
  expect(await updatePlugins(["gitty"])).toEqual([{ name: "gitty", from: "1.0.0", to: "2.0.0" }])
}, 60_000)

test("keeps nothing of a package that is not a plugin, needs another API, or takes a name in use", async () => {
  const plain = tempFolder("plain")
  writeFileSync(join(plain, "package.json"), JSON.stringify({ name: "not-a-plugin", version: "1.0.0" }))
  await expect(addPlugin(plain)).rejects.toThrow("has no comet field")
  await expect(addPlugin(pluginPackage("unranged", "1.0.0", { name: "unranged" }))).rejects.toThrow("has no api range")
  await expect(addPlugin(pluginPackage("future", "1.0.0", { name: "future", api: "^9.0.0" }))).rejects.toThrow("needs Comet's plugin API ^9.0.0")
  installPlugin("taken", "export default 1")
  await expect(addPlugin(pluginPackage("taken", "1.0.0"))).rejects.toThrow("already in")
  expect(JSON.parse(readFileSync(join(packagesFolder(), "package.json"), "utf8")).dependencies ?? {}).toEqual({})
  expect(existsSync(join(packagesFolder(), "node_modules", "not-a-plugin"))).toBe(false)
  expect(listPlugins().map((plugin) => [plugin.name, plugin.kind])).toEqual([["taken", "local"]])
}, 60_000)

test("an update that breaks a plugin puts every package back", async () => {
  const repo = gitPackage("steady")
  await addPlugin(repo.source)
  repo.commit("2.0.0", { name: "steady", api: "^9.0.0" })
  await expect(updatePlugins()).rejects.toThrow("needs Comet's plugin API ^9.0.0")
  expect(listPlugins().find((plugin) => plugin.name === "steady")?.manifest?.version).toBe("1.0.0")
}, 60_000)

test.each([
  ["fails its check", { comet: { name: "hello", api: "^9.0.0" } }, "needs Comet's plugin API ^9.0.0"],
  ["cannot install what it needs", { dependencies: { gone: "file:/no/such/folder" } }, "gone"],
])("a folder's update that %s leaves every plugin as it was installed, and it still loads", async (_, broken, error) => {
  const hello = pluginPackage("hello", "1.0.0"), other = pluginPackage("other", "1.0.0")
  await addPlugin(hello)
  await addPlugin(other)
  setPluginOn("hello", true)
  const replace = (file: string, text: string) => { writeFileSync(`${file}.new`, text); renameSync(`${file}.new`, file) }
  for (const folder of [hello, other]) {
    const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"))
    replace(join(folder, "package.json"), JSON.stringify({ ...pkg, version: "2.0.0", ...(folder === hello ? broken : { comet: { name: "other", api: "^9.0.0" } }) }))
    replace(join(folder, "index.tsx"), readFileSync(join(folder, "index.tsx"), "utf8").replace("hello<", "broken<"))
  }
  await expect(updatePlugins(["hello"])).rejects.toThrow(error)
  expect(listPlugins().map((plugin) => [plugin.name, plugin.manifest?.version, plugin.error])).toEqual([["hello", "1.0.0", undefined], ["other", "1.0.0", undefined]])
  expect(readdirSync(packagesFolder()).sort()).toEqual(["bun.lock", "node_modules", "package.json"])
  const { plugins, layouts, layout, textOf } = harness()
  await layouts.openPanel("tab-1", "hello.main")
  await until(() => textOf("hello", layout("tab-1")!.panels[0]!.root) === "hello")
  plugins.stop()
}, 60_000)

test("a failed update puts back every file with its time and mode, and every link as it was", async () => {
  const source = pluginPackage("hello", "1.0.0")
  writeFileSync(join(source, "run.js"), "#!/usr/bin/env bun\n", { mode: 0o755 })
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"))
  writeFileSync(join(source, "package.json"), JSON.stringify({ ...pkg, bin: { hello: "run.js" } }))
  await addPlugin(source)
  const modules = join(packagesFolder(), "node_modules")
  const installed = () => readdirSync(modules, { recursive: true, encoding: "utf8" }).sort().flatMap((path) => {
    const file = join(modules, path), stat = lstatSync(file, { bigint: true })
    if (stat.isSymbolicLink()) return [[path, readlinkSync(file)]]
    return stat.isFile() ? [[path, stat.mode, stat.mtimeNs]] : []
  })
  const before = installed()
  expect(before).toContainEqual([join(".bin", "hello"), join("..", "comet-plugin-hello", "run.js")])
  setVersion(source, "2.0.0", { name: "hello", api: "^9.0.0" })
  await expect(updatePlugins()).rejects.toThrow("needs Comet's plugin API ^9.0.0")
  expect(installed()).toEqual(before)
}, 60_000)

test("links a folder and removes only the link, and never removes a folder made by hand", async () => {
  const folder = pluginPackage("linked", "1.0.0")
  expect(linkPlugin(folder)).toMatchObject({ name: "linked", kind: "linked", source: folder })
  await removePlugin("linked")
  expect(existsSync(join(folder, "index.tsx"))).toBe(true)

  installPlugin("handmade", "export default 1")
  turnOn({ everywhere: ["handmade"] })
  await expect(removePlugin("handmade")).rejects.toThrow("Comet did not install handmade")
  expect(existsSync(join(home(), "plugins", "handmade", "index.tsx"))).toBe(true)
  await expect(updatePlugins(["handmade"])).rejects.toThrow("Comet did not install handmade, so it cannot update it.")
})

test("refuses a source, a folder or a name it cannot use, before it runs Bun", async () => {
  await expect(addPlugin("--help")).rejects.toThrow(`"--help" is not a plugin source.`)
  await expect(addPlugin("  ")).rejects.toThrow("is not a plugin source.")
  expect(listPlugins()).toEqual([])
  await expect(updatePlugins(["nope"])).rejects.toThrow("No plugin named nope is installed. There are none.")
  await expect(removePlugin("nope")).rejects.toThrow("No plugin named nope is in")

  expect(() => linkPlugin(tempFolder("empty"))).toThrow("has no index.tsx or index.ts")
  const badly = join(tempFolder("source"), "Bad Name")
  mkdirSync(badly)
  writeFileSync(join(badly, "index.tsx"), "export default 1")
  expect(() => linkPlugin(badly)).toThrow("Bad Name is not a plugin name")
  expect(existsSync(join(home(), "plugins", "Bad Name"))).toBe(false)

  mkdirSync(join(home(), "plugins"), { recursive: true })
  const target = tempFolder("outside-target")
  const outsideLink = join(home(), "outside-link")
  symlinkSync(target, outsideLink)
  await expect(removePlugin("../outside-link")).rejects.toThrow("is not a plugin name")
  expect(lstatSync(outsideLink).isSymbolicLink()).toBe(true)
})

test("links a folder with no manifest under its own name, and keeps its settings unless removed with purge", async () => {
  const plain = join(tempFolder("source"), "plain")
  mkdirSync(plain)
  writeFileSync(join(plain, "index.tsx"), "export default 1")
  expect(linkPlugin(plain)).toEqual({ name: "plain", kind: "linked", source: plain })
  const other = pluginPackage("other", "1.0.0")
  linkPlugin(other)
  installPlugin("handmade", "export default 1")

  expect(await availableUpdate(listPlugins().find((found) => found.name === "plain")!)).toBeUndefined()
  expect(await updatePlugins()).toEqual([])
  await expect(updatePlugins(["handmade", "plain"])).rejects.toThrow("Comet did not install handmade, plain, so it cannot update them.")
  await expect(updatePlugins(["nope"])).rejects.toThrow("No plugin named nope is installed. There are: handmade, other, plain.")

  const settings = [{ key: "repo", title: "Repository", type: "string" as const }]
  savePluginSetting("plain", settings, "repo", "a/b")
  savePluginSetting("other", settings, "repo", "c/d")
  await removePlugin("plain")
  expect(hasPluginSettings("plain")).toBe(true)
  await removePlugin("other", { purge: true })
  expect(hasPluginSettings("other")).toBe(false)

  const gone = join(tempFolder("source"), "gone")
  mkdirSync(gone)
  writeFileSync(join(gone, "index.tsx"), "export default 1")
  linkPlugin(gone)
  rmSync(gone, { recursive: true })
  expect(listPlugins().find((found) => found.name === "gone")?.error).toBe(`gone links to ${gone}, which is gone.`)
})

test("turns a plugin on and off everywhere and per project, keeping a project's saved key", () => {
  turnOn({ projects: { "~/code/web": ["a"] } })
  setPluginOn("b", true, join(process.env.HOME!, "code/web"))
  setPluginOn("c", true, "/work/api")
  setPluginOn("d", true)
  expect(JSON.parse(readFileSync(join(home(), "plugins.json"), "utf8"))).toEqual({ everywhere: ["d"], projects: { "~/code/web": ["a", "b"], "/work/api": ["c"] } })
  setPluginOn("c", false, "/work/api")
  expect(whereOn("a")).toEqual({ everywhere: false, projects: [join(process.env.HOME!, "code/web")] })
  expect(JSON.parse(readFileSync(join(home(), "plugins.json"), "utf8")).projects).toEqual({ "~/code/web": ["a", "b"] })
})

test("tells a running Comet when a plugin is installed, updated, turned on, linked or removed", async () => {
  let changes = 0
  const stop = watchInstalls(() => changes++)
  const settled = async (count: number) => {
    await until(() => changes >= count)
    await Bun.sleep(400)
    expect(changes).toBe(count)
  }
  const repo = gitPackage("watched")
  await addPlugin(repo.source)
  await settled(1)
  repo.commit("2.0.0")
  await updatePlugins()
  await settled(2)
  setPluginOn("watched", true)
  await settled(3)
  await removePlugin("watched")
  await settled(4)
  linkPlugin(pluginPackage("linked", "1.0.0"))
  await settled(5)
  const folder = pluginPackage("copied", "1.0.0")
  await addPlugin(folder)
  await settled(6)
  setVersion(folder, "1.1.0")
  expect(await updatePlugins()).toEqual([{ name: "copied", from: "1.0.0", to: "1.1.0" }])
  await settled(7)
  setVersion(folder, "2.0.0", { name: "copied", api: "^9.0.0" })
  await expect(updatePlugins()).rejects.toThrow("needs Comet's plugin API ^9.0.0")
  await settled(7)
  stop()
}, 60_000)

test("finds a plugin by its name or its package, refuses a source installed already, and updates only the one named", async () => {
  installPlugin("handmade", "export default 1")
  await addPlugin(pluginPackage("alpha", "1.0.0"))
  const beta = pluginPackage("beta", "1.0.0")
  expect(await addPlugin(beta)).toMatchObject({ name: "beta", package: "comet-plugin-beta" })
  await expect(addPlugin(beta)).rejects.toThrow(`beta is installed from ${beta} already.`)

  await expect(updatePlugins(["nope"])).rejects.toThrow("There are: alpha (comet-plugin-alpha), beta (comet-plugin-beta), handmade.")
  expect(await updatePlugins(["comet-plugin-beta"])).toEqual([{ name: "beta", from: "1.0.0", to: "1.0.0" }])
}, 60_000)

test("names the plugin whose source folder is gone, which stops every install", async () => {
  installPlugin("a-local", "export default 1")
  const gone = pluginPackage("gone", "1.0.0")
  await addPlugin(gone)
  rmSync(gone, { recursive: true })
  await expect(addPlugin(pluginPackage("next", "1.0.0"))).rejects.toThrow("The folder gone was installed from is gone")
  await removePlugin("gone")
  expect(await addPlugin(pluginPackage("next", "1.0.0"))).toMatchObject({ name: "next" })
}, 60_000)

test("says a package npm does not know is not on npm", async () => {
  await expect(addPlugin("@comet-test-nobody/no-such-plugin-" + Date.now())).rejects.toThrow("is not on npm. Check its name")
}, 60_000)

test("finds the newer commit a git source has, and nothing once it is taken", async () => {
  const repo = gitPackage("fresh")
  const plugin = await addPlugin(repo.source)
  expect(await availableUpdate(plugin)).toBeUndefined()
  repo.commit("1.1.0")
  const newer = await availableUpdate(listPlugins().find((found) => found.name === "fresh")!)
  expect(newer).toMatch(/^[0-9a-f]{7}$/)
  await updatePlugins(["fresh"])
  expect(await availableUpdate(listPlugins().find((found) => found.name === "fresh")!)).toBeUndefined()
  rmSync(repo.folder, { recursive: true })
  expect(await availableUpdate(listPlugins().find((found) => found.name === "fresh")!)).toBeUndefined()
}, 60_000)

test("offers a folder's version when it differs from the installed one", async () => {
  const source = pluginPackage("local", "1.0.0")
  await addPlugin(source)
  const installed = () => listPlugins().find((found) => found.name === "local")!
  expect(await availableUpdate(installed())).toBeUndefined()
  setVersion(source, "1.2.0")
  expect(await availableUpdate(installed())).toBe("1.2.0")
  rmSync(source, { recursive: true })
  expect(await availableUpdate(installed())).toBeUndefined()
}, 60_000)
