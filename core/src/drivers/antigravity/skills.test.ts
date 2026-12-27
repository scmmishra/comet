import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { appendFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import * as files from "node:fs/promises"
import { dirname, join } from "node:path"
import { readJsonFile } from "../../platform/data-files"
import { tempFolder, useTempHome } from "../../test-support"
import { antigravityHome, commandsPath, geminiHome } from "./home"
import { CommandCache } from "./skills"

beforeEach(() => useTempHome())
afterEach(() => mock.restore())

const GOAL = { name: "goal", description: "Set a goal", argumentHint: "<goal>", builtin: true, ownProject: false, group: "Antigravity" }
const offered = (...names: string[]) => [{ name: "goal", description: " Set a goal ", input: { hint: "<goal>" } }, ...names.map((name) => ({ name, description: `Does ${name}` }))]
const skill = (folder: string, name = folder.split("/").at(-1)!) => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Does ${name}\n---\n`)
  return join(folder, "SKILL.md")
}
const own = (name: string, path: string) => ({ name, description: `Does ${name}`, path, ownProject: true, group: "Project" })
const user = (name: string, path: string) => ({ name, description: `Does ${name}`, path, ownProject: false, group: "User" })

test("gives each skill its file and its scope, and leaves agy's own commands as built in", async () => {
  const project = tempFolder("project"), elsewhere = tempFolder("elsewhere")
  const lint = skill(join(geminiHome(), "config", "skills", "lint")), plan = skill(join(geminiHome(), "antigravity-acp", "skills", "planning"), "plan")
  const ship = skill(join(project, ".agents", "skills", "ship")), test = skill(join(project, ".agent", "skills", "test"))
  const shared = skill(join(elsewhere, "shared")), one = skill(join(elsewhere, "one"))
  writeFileSync(join(geminiHome(), "config", "skills.json"), JSON.stringify({ inherits: [{ path: join(geminiHome(), "config", "more", "list.json") }, { path: join(geminiHome(), "config", "skills.json") }], entries: [{ path: one.slice(0, -"/SKILL.md".length) }, 7, { path: "gone" }] }))
  mkdirSync(join(geminiHome(), "config", "more"), { recursive: true })
  writeFileSync(join(geminiHome(), "config", "more", "list.json"), JSON.stringify({ entries: [{ path: dirname(dirname(shared)) }] }))

  const cache = new CommandCache(commandsPath)
  await cache.learn(project, [...offered("lint", "ship", "plan", "test", "shared", "one", "bundled"), { name: "ship", description: "Again" }, { name: " ", description: "Nameless" }])
  expect(await cache.of(project)).toEqual([
    GOAL,
    { name: "bundled", description: "Does bundled", builtin: true, ownProject: false, group: "Antigravity" },
    own("ship", ship), own("test", test),
    user("lint", lint), user("plan", plan), user("shared", shared), user("one", one),
  ])
})

// As agy 1.6.4 listed the same skills on a Mac.
test("takes a skill that is in several folders from the one agy takes it from, the repo's root first", async () => {
  const repo = tempFolder("project"), project = join(repo, "app"), home = geminiHome(), listed = tempFolder("listed")
  mkdirSync(join(repo, ".git"))
  const at = (level: string) => [".agent", ".agents", "_agent", "_agents"].map((name) => join(level, name, "skills"))
  const folders = [...at(repo), join(repo, "root"), ...at(project), join(project, "one"), join(project, "inherited"), join(project, "two"), join(home, "antigravity-acp", "skills"), join(home, "config", "skills"), listed]
  const pairs = folders.slice(1).map((folder, i) => { const name = `pair-${i}`, first = skill(join(folders[i]!, name)); skill(join(folder, name)); return { name, path: first } })
  const lists = { [join(repo, "_agent", "skills.json")]: { entries: [{ path: "root" }] }, [join(project, ".agents", "skills.json")]: { inherits: [{ path: "lists/more.json" }], entries: [{ path: "one" }] }, [join(project, "lists", "more.json")]: { entries: [{ path: "../inherited" }] }, [join(project, ".agent", "skills.json")]: { entries: [{ path: "two" }] }, [join(home, "config", "skills.json")]: { entries: [{ path: listed }] } }
  for (const [file, list] of Object.entries(lists)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(list)) }
  const cache = new CommandCache(commandsPath)
  await cache.learn(project, offered(...pairs.map((pair) => pair.name)))
  expect((await cache.of(project)).flatMap(({ name, path }) => (path ? [{ name, path }] : []))).toEqual(pairs)
})

test("lists for a project no skill that agy leaves out: in .gemini, behind a link out of the project, with no header, or beside a list that names it", async () => {
  const project = tempFolder("project"), outside = skill(join(tempFolder("outside"), "secret")), kept = skill(join(project, "lists", "kept"))
  skill(join(project, ".gemini", "skills", "gem")); skill(join(project, ".agents", "tools", "near"))
  mkdirSync(join(project, ".agents", "skills", "bare"), { recursive: true })
  writeFileSync(join(project, ".agents", "skills", "bare", "SKILL.md"), "Only text.\n")
  symlinkSync(dirname(outside), join(project, ".agents", "skills", "linked"))
  writeFileSync(join(project, ".agents", "skills.json"), JSON.stringify({ entries: [{ path: "tools" }, { path: "./lists" }] }))
  expect(await new CommandCache(commandsPath).of(project)).toEqual([own("kept", kept)])
})

test("shows a project's skills only in that project, also after a restart", async () => {
  const a = tempFolder("a"), b = tempFolder("b"), c = tempFolder("c")
  const lint = skill(join(geminiHome(), "config", "skills", "lint")), ship = skill(join(a, ".agents", "skills", "ship")), deploy = skill(join(b, ".agent", "skills", "deploy"))
  const cache = new CommandCache(commandsPath)
  expect(await cache.of(c)).toEqual([])
  await cache.learn(a, offered("lint", "ship"))
  for (const known of [cache, new CommandCache(commandsPath)]) {
    expect(await known.of(a)).toEqual([GOAL, own("ship", ship), user("lint", lint)])
    expect(await known.of(b)).toEqual([GOAL, own("deploy", deploy), user("lint", lint)])
    expect(await known.of(c)).toEqual([GOAL, user("lint", lint)])
  }
})

test("keeps a user's skill for the other projects when one project has a skill of that name", async () => {
  const a = tempFolder("a"), b = tempFolder("b"), file = skill(join(geminiHome(), "config", "skills", "review")), shadow = skill(join(a, ".agents", "skills", "review"))
  writeFileSync(file, "---\nname: review\ndescription: The user's own\n---\n")
  const cache = new CommandCache(commandsPath), [goal, review] = offered("review")
  await cache.learn(a, [goal!, { ...review!, input: { hint: "<file>" } }])
  for (const known of [cache, new CommandCache(commandsPath)]) expect(await known.of(b)).toEqual([GOAL, { ...user("review", file), description: "The user's own" }])
  expect(await cache.of(a)).toEqual([GOAL, { ...own("review", shadow), argumentHint: "<file>" }])
  expect(await new CommandCache(commandsPath).of(a)).toEqual([GOAL, own("review", shadow)])
})

test("keeps the user's skills for the other projects when a project links to their folder", async () => {
  const project = tempFolder("project"), folder = join(geminiHome(), "config", "skills"), review = skill(join(folder, "review"))
  mkdirSync(join(project, ".agents"))
  symlinkSync(folder, join(project, ".agents", "skills"))
  const cache = new CommandCache(commandsPath)
  await cache.learn(project, offered("review"))
  for (const dir of [project, tempFolder("other")]) expect(await new CommandCache(commandsPath).of(dir)).toEqual([GOAL, user("review", review)])
})

test("leaves the list of an older Comet to it, and does not read it, since it holds the skills of its last project too", async () => {
  const project = tempFolder("project"), older = join(antigravityHome(), "commands.json"), list = [GOAL, { name: "ship", description: "Does ship", builtin: true, ownProject: false, group: "Antigravity" }]
  mkdirSync(antigravityHome(), { recursive: true })
  writeFileSync(older, JSON.stringify(list))
  const cache = new CommandCache(commandsPath)
  expect(await cache.of(project)).toEqual([])
  await cache.learn(project, offered("plan"))
  expect(readJsonFile<unknown[]>(older)).toEqual(list)
  expect((await new CommandCache(commandsPath).of(project)).map((s) => s.name)).toEqual(["goal", "plan"])
})

test("takes no file or description too large for a skill, and a project's own list only from the project", async () => {
  const project = tempFolder("project"), outside = tempFolder("outside")
  const kept = skill(join(project, "tools", "kept"))
  mkdirSync(join(project, ".agents"))
  skill(join(outside, "secret"))
  appendFileSync(skill(join(project, "tools", "large")), "x".repeat(1_000_000))
  writeFileSync(skill(join(project, "tools", "wordy")), `---\ndescription: ${"x".repeat(20_000)}\n---\n`)
  skill(join(project, "more", "listed"))
  writeFileSync(join(project, "large.json"), JSON.stringify({ entries: [{ path: "more" }] }) + " ".repeat(1_000_000))
  writeFileSync(join(project, ".agents", "skills.json"), JSON.stringify({ inherits: [{ path: "large.json" }], entries: [{ path: "tools" }, { path: outside }] }))
  expect(await new CommandCache(commandsPath).of(project)).toEqual([own("kept", kept)])
})

test("reads a folder that a project names many times once, and few files at a time", async () => {
  const project = tempFolder("project"), kept = skill(join(project, "tools", "kept"))
  for (let i = 0; i < 1_000; i++) writeFileSync(join(project, "tools", `${i}.txt`), "")
  symlinkSync("tools", join(project, "link"))
  mkdirSync(join(project, ".agents"))
  writeFileSync(join(project, ".agents", "skills.json"), JSON.stringify({ entries: Array.from({ length: 1_000 }, (_, i) => ({ path: ["tools", "./tools/", "link"][i % 3] })) }))
  const real = files.stat, open = { now: 0, most: 0 }
  const stats = spyOn(files, "stat").mockImplementation((async (path: string) => {
    open.most = Math.max(open.most, ++open.now)
    try { return await real(path) } finally { open.now-- }
  }) as typeof files.stat)
  expect(await new CommandCache(commandsPath).of(project)).toEqual([own("kept", kept)])
  expect(stats.mock.calls.length).toBeWithin(1_000, 1_050)
  expect(open.most).toBeLessThan(100)
})

test("stops at a limit of folders, lists and files that a project names", async () => {
  const project = tempFolder("project"), numbers = Array.from({ length: 200 }, (_, i) => i)
  for (const i of numbers) skill(join(project, "folders", `${i}`, `skill-${i}`))
  for (let i = 0; i < 6_000; i++) writeFileSync(join(project, "folders", "0", `${i}.txt`), "")
  mkdirSync(join(project, ".agents"))
  for (const i of numbers) writeFileSync(join(project, `${i}.json`), JSON.stringify({ inherits: [{ path: `${i + 1}.json` }] }))
  writeFileSync(join(project, ".agents", "skills.json"), JSON.stringify({ inherits: [{ path: "0.json" }], entries: numbers.map((i) => ({ path: `folders/${i}` })) }))
  const stats = spyOn(files, "stat"), read = (part: string) => new Set(stats.mock.calls.flatMap(([path]) => (`${path}`.includes(part) ? [path] : []))).size
  expect(await new CommandCache(commandsPath).of(project)).toHaveLength(49)
  expect(read("/folders/0/")).toBe(5_001)
  expect(read(".json")).toBe(54)
})

test("drops a skill whose file is gone, not list it as one of agy's commands", async () => {
  const project = tempFolder("project")
  const lint = skill(join(geminiHome(), "config", "skills", "lint")), ship = skill(join(project, ".agents", "skills", "ship"))
  const cache = new CommandCache(commandsPath)
  await cache.learn(project, offered("lint", "ship"))
  rmSync(lint)
  rmSync(ship)
  expect(await cache.of(project)).toEqual([GOAL])
  expect(await new CommandCache(commandsPath).of(tempFolder("other"))).toEqual([GOAL])
})
