import { beforeEach, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { readJsonFile } from "../../platform/data-files"
import { tempFolder, useTempHome } from "../../test-support"
import { antigravityHome, commandsPath, geminiHome } from "./home"
import { CommandCache } from "./skills"

beforeEach(() => useTempHome())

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
  const ship = skill(join(project, ".agents", "skills", "ship")), test = skill(join(project, ".gemini", "skills", "test"))
  const shared = skill(join(elsewhere, "shared")), one = skill(join(elsewhere, "one"))
  writeFileSync(join(geminiHome(), "config", "skills.json"), JSON.stringify({ inherits: [{ path: "more/list.json" }, { path: "skills.json" }], entries: [{ path: one.slice(0, -"/SKILL.md".length) }, 7, { path: "gone" }] }))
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

test("takes no file too large for a skill, and a project's own list only from the project", async () => {
  const project = tempFolder("project"), outside = tempFolder("outside")
  const kept = skill(join(project, "tools", "kept"))
  mkdirSync(join(project, ".agents"))
  skill(join(outside, "secret"))
  appendFileSync(skill(join(project, "tools", "large")), "x".repeat(1_000_000))
  skill(join(project, "more", "listed"))
  writeFileSync(join(project, "large.json"), JSON.stringify({ entries: [{ path: "more" }] }) + " ".repeat(1_000_000))
  writeFileSync(join(project, ".agents", "skills.json"), JSON.stringify({ inherits: [{ path: "large.json" }], entries: [{ path: "tools" }, { path: outside }] }))
  expect(await new CommandCache(commandsPath).of(project)).toEqual([own("kept", kept)])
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
