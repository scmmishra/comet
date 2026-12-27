import { beforeEach, expect, test } from "bun:test"
import type { CoreMessage } from "@comet/protocol"
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, until, useTempHome } from "../test-support"
import { pluginManager } from "./manage"

beforeEach(() => useTempHome())

test("tells every client what changed, or the one that asked why it failed, and then sends the plugins whole", async () => {
  const source = join(realpathSync(tempFolder("source")), "demo")
  mkdirSync(source)
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "comet-plugin-demo", version: "1.0.0", comet: { name: "demo", title: "Demo", api: "^0.2.0" } }))
  writeFileSync(join(source, "index.tsx"), "export default 1\n")
  const sent: (CoreMessage | { asker: CoreMessage })[] = [], asker = (message: CoreMessage) => void sent.push({ asker: message })
  const manager = pluginManager((message) => sent.push(message))

  await manager.add(source, asker)
  await manager.toggle("demo", true, undefined, asker)
  await manager.remove("nothing", asker)
  await manager.toggle("demo", true, "/no/such/folder", asker)
  await manager.toggle("demo", false, "/no/such/folder", asker)
  await manager.add("--global", asker)
  expect(sent).toEqual([
    { type: "notice", message: "Installed demo." },
    { type: "plugins", plugins: [{ name: "demo", kind: "installed", source, title: "Demo", version: "1.0.0", everywhere: false, projects: [], settings: [], values: {}, missing: [] }] },
    { type: "notice", message: "demo is on everywhere." },
    { type: "plugins", plugins: [{ name: "demo", kind: "installed", source, title: "Demo", version: "1.0.0", everywhere: true, projects: [], settings: [], values: {}, missing: [] }] },
    { asker: { type: "error", message: "Comet could not remove nothing", detail: expect.stringContaining("No plugin named nothing") } },
    { type: "plugins", plugins: [expect.objectContaining({ name: "demo" })] },
    { asker: { type: "error", message: "Comet could not turn demo on", detail: expect.any(String) } },
    { type: "plugins", plugins: [expect.objectContaining({ name: "demo", projects: [] })] },
    { type: "notice", message: "demo is off in /no/such/folder." },
    { type: "plugins", plugins: [expect.objectContaining({ name: "demo", everywhere: true })] },
    { asker: { type: "error", message: "Comet could not install --global", detail: '"--global" is not a plugin source.' } },
    { type: "plugins", plugins: [expect.objectContaining({ name: "demo" })] },
  ])
}, 60_000)

test("saves a setting quietly, and lists it with the plugin, or says why it could not", async () => {
  const source = join(tempFolder("source"), "prs")
  mkdirSync(source)
  const settings = [{ key: "repo", title: "Repository", type: "string", required: true }]
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "comet-plugin-prs", version: "1.0.0", comet: { name: "prs", api: "^0.2.0", settings } }))
  writeFileSync(join(source, "index.tsx"), "export default 1\n")
  const sent: CoreMessage[] = []
  const manager = pluginManager((message) => sent.push(message))
  await manager.add(source, () => {})
  const listed = () => (sent.findLast((message) => message.type === "plugins") as Extract<CoreMessage, { type: "plugins" }>).plugins.find((plugin) => plugin.name === "prs")!
  expect(listed()).toMatchObject({ settings, values: {}, missing: ["repo"] })
  sent.length = 0
  const replied: CoreMessage[] = [], reply = (message: CoreMessage) => void replied.push(message)
  await manager.setting("prs", "repo", "chatwoot/chatwoot", reply)
  expect(sent.map((message) => message.type)).toEqual(["plugins"])
  expect(listed()).toMatchObject({ values: { repo: "chatwoot/chatwoot" }, missing: [] })
  await manager.setting("prs", "repo", "a\nb", reply)
  expect(replied).toEqual([{ type: "error", message: "Comet could not save repo for prs", detail: "Repository must be a value that is one line." }])
  expect(sent.map((message) => message.type)).toEqual(["plugins", "plugins"])
}, 60_000)

test("lists a plugin's description, and a broken plugin with its error", () => {
  const plugin = (name: string, manifest: string) => {
    mkdirSync(join(process.env.COMET_HOME!, "plugins", name), { recursive: true })
    writeFileSync(join(process.env.COMET_HOME!, "plugins", name, "package.json"), manifest)
    writeFileSync(join(process.env.COMET_HOME!, "plugins", name, "index.tsx"), "export default 1\n")
  }
  plugin("broken", "{ not json")
  plugin("described", JSON.stringify({ description: "Shows a note.", comet: { name: "described", api: "^0.2.0" } }))
  const replied: CoreMessage[] = []
  pluginManager(() => {}).list((message) => replied.push(message))
  expect(replied).toEqual([
    {
      type: "plugins",
      plugins: [
        { name: "broken", kind: "local", error: expect.any(String), everywhere: false, projects: [], settings: [], values: {}, missing: [] },
        { name: "described", kind: "local", description: "Shows a note.", everywhere: false, projects: [], settings: [], values: {}, missing: [] },
      ],
    },
  ])
})

test("saves a setting for the plugin it names, and says why when there is no such plugin or setting", async () => {
  const plugin = (name: string, manifest: string) => {
    mkdirSync(join(process.env.COMET_HOME!, "plugins", name), { recursive: true })
    writeFileSync(join(process.env.COMET_HOME!, "plugins", name, "package.json"), manifest)
    writeFileSync(join(process.env.COMET_HOME!, "plugins", name, "index.tsx"), "export default 1\n")
  }
  plugin("alpha", JSON.stringify({ comet: { name: "alpha", api: "^0.2.0" } }))
  plugin("broken", "{ not json")
  plugin("prs", JSON.stringify({ comet: { name: "prs", api: "^0.2.0", settings: [{ key: "repo", title: "Repository", type: "string" }] } }))
  const sent: CoreMessage[] = []
  const manager = pluginManager((message) => sent.push(message))
  const replied: CoreMessage[] = [], reply = (message: CoreMessage) => void replied.push(message)
  await manager.setting("prs", "repo", "chatwoot/chatwoot", reply)
  await manager.setting("ghost", "repo", "x", reply)
  await manager.setting("broken", "repo", "x", reply)
  expect(replied).toEqual([
    { type: "error", message: "Comet could not save repo for ghost", detail: "No plugin named ghost is installed." },
    { type: "error", message: "Comet could not save repo for broken", detail: "broken has no setting named repo. It has none." },
  ])
  const listed = (sent.findLast((message) => message.type === "plugins") as Extract<CoreMessage, { type: "plugins" }>).plugins
  expect(listed.find((found) => found.name === "prs")?.values).toEqual({ repo: "chatwoot/chatwoot" })
})

test("turns a plugin on in a project and says where, or says why it could not turn one off", async () => {
  const project = realpathSync(tempFolder("project"))
  const sent: (CoreMessage | { asker: CoreMessage })[] = [], asker = (message: CoreMessage) => void sent.push({ asker: message })
  const manager = pluginManager((message) => sent.push(message))
  await manager.toggle("demo", true, project, asker)
  await manager.toggle("demo", false, undefined, asker)
  writeFileSync(join(process.env.COMET_HOME!, "plugins.json"), "{ not json")
  await manager.toggle("demo", false, undefined, asker)
  expect(sent.filter((message) => "asker" in message || message.type !== "plugins")).toEqual([
    { type: "notice", message: `demo is on in ${project}.` },
    { type: "notice", message: "demo is off everywhere." },
    { asker: { type: "error", message: "Comet could not turn demo off", detail: expect.stringContaining("is not valid JSON") } },
  ])
})

test("answers a list at once, then sends it again when a check finds an update", async () => {
  const folder = join(tempFolder("source"), "gitty")
  mkdirSync(folder)
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "comet-plugin-gitty", version: "1.0.0", comet: { name: "gitty", api: "^0.2.0" } }))
  writeFileSync(join(folder, "index.tsx"), "export default 1\n")
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: folder, stdout: "ignore", stderr: "ignore" })
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-qm", "one")
  const broadcast: CoreMessage[] = []
  const manager = pluginManager((message) => broadcast.push(message))
  await manager.add(`git+file://${folder}`, () => {})
  writeFileSync(join(folder, "index.tsx"), "export default 2\n")
  git("commit", "-qam", "two")

  const replied: CoreMessage[] = []
  broadcast.length = 0
  manager.list((message) => replied.push(message))
  expect((replied[0] as Extract<CoreMessage, { type: "plugins" }>).plugins[0]!.update).toBeUndefined()
  await until(() => broadcast.length > 0)
  expect((broadcast[0] as Extract<CoreMessage, { type: "plugins" }>).plugins[0]!.update).toMatch(/^[0-9a-f]{7}$/)

  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "comet-plugin-gitty", version: "1.1.0", comet: { name: "gitty", api: "^0.2.0" } }))
  git("commit", "-qam", "three")
  broadcast.length = 0
  await manager.update(["gitty"], () => {})
  await manager.update(["gitty"], () => {})
  expect(broadcast.filter((message) => message.type === "notice")).toEqual([
    { type: "notice", message: "Updated gitty to 1.1.0." },
    { type: "notice", message: "The plugins are up to date." },
  ])
  writeFileSync(join(folder, "index.tsx"), "export default 4\n")
  git("commit", "-qam", "four")
  broadcast.length = 0
  replied.length = 0
  manager.list((message) => replied.push(message))
  expect((replied[0] as Extract<CoreMessage, { type: "plugins" }>).plugins[0]!.update).toBeUndefined()
  await until(() => broadcast.length > 0)
  expect((broadcast[0] as Extract<CoreMessage, { type: "plugins" }>).plugins[0]!.update).toMatch(/^[0-9a-f]{7}$/)
}, 60_000)

test("says what is wrong with a corrupt plugins.json and never writes over it, then works again once it is fixed, and blocks bad names over the socket", async () => {
  mkdirSync(join(process.env.COMET_HOME!, "plugins", "demo"), { recursive: true })
  writeFileSync(join(process.env.COMET_HOME!, "plugins", "demo", "package.json"), JSON.stringify({ comet: { name: "demo", api: "^0.2.0" } }))
  writeFileSync(join(process.env.COMET_HOME!, "plugins", "demo", "index.tsx"), "export default 1\n")

  const target = tempFolder("outside-target")
  const outsideLink = join(process.env.COMET_HOME!, "outside-link")
  symlinkSync(target, outsideLink)

  const sent: CoreMessage[] = [], hear = (message: CoreMessage) => void sent.push(message)
  const manager = pluginManager(hear)

  const file = join(process.env.COMET_HOME!, "plugins.json"), broken = '{ "everywhere": ["demo"], // on\n'
  writeFileSync(file, broken)
  const listing = { type: "plugins", plugins: [], problem: `${file} is not valid JSON, so no plugin is on.` } as const
  const replied: CoreMessage[] = []
  manager.list((message) => replied.push(message))
  expect(replied).toEqual([listing])
  await manager.toggle("demo", true, undefined, hear)
  await manager.toggle("demo", false, undefined, hear)
  expect(sent).toEqual([
    { type: "error", message: "Comet could not turn demo on", detail: listing.problem },
    listing,
    { type: "error", message: "Comet could not turn demo off", detail: listing.problem },
    listing,
  ])
  expect(readFileSync(file, "utf8")).toBe(broken)

  writeFileSync(join(process.env.COMET_HOME!, "plugins.json"), JSON.stringify({ everywhere: [] }))
  sent.length = 0
  await manager.remove("../outside-link", hear)
  await manager.toggle("../bad", true, undefined, hear)
  expect(lstatSync(outsideLink).isSymbolicLink()).toBe(true)
  expect(sent.filter((m) => m.type === "error")).toHaveLength(2)

  sent.length = 0
  await manager.toggle("demo", true, undefined, hear)
  expect(sent).toEqual([
    { type: "notice", message: "demo is on everywhere." },
    { type: "plugins", plugins: [expect.objectContaining({ name: "demo", everywhere: true })] },
  ])
})
