import { expect, test } from "bun:test"
import { existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { repoWithWorktree, tempFolder, useTempHome } from "../test-support"
import { forgetPlugin, pluginProjects, pluginsOn, setPluginOn, whereOn } from "./config"
import { turnOn } from "./test-plugins"

useTempHome()

test("turns plugins on everywhere and for a project named by its folder, with ~ and a trailing slash", () => {
  turnOn({ everywhere: ["newrelic"], projects: { "~/work/chatwoot/": ["support"], "/work/other": ["other"] } })
  expect(pluginsOn(join(homedir(), "work/chatwoot"))).toEqual(["newrelic", "support"])
  expect(pluginsOn("/work/elsewhere")).toEqual(["newrelic"])
})

test("turns every plugin off without a file, and reports a broken one", () => {
  rmSync(join(process.env.COMET_HOME!, "plugins.json"), { force: true })
  expect(pluginsOn("/work/chatwoot")).toEqual([])
  writeFileSync(join(process.env.COMET_HOME!, "plugins.json"), "{ not json")
  expect(() => pluginsOn("/work/chatwoot")).toThrow("not valid JSON")
})

test("reports a list that is not an array, and a plugin name a full id cannot carry", () => {
  turnOn({ everywhere: "newrelic" as unknown as string[] })
  expect(() => pluginsOn("/work/chatwoot")).toThrow("everywhere as something other than an array")
  turnOn({ projects: { "/work/other": ["my.plugin"] } })
  expect(() => pluginsOn("/work/chatwoot")).toThrow('names a plugin "my.plugin"')
  turnOn({ everywhere: [7 as unknown as string] })
  expect(() => pluginsOn("/work/chatwoot")).toThrow("names a plugin 7 in everywhere")
})

test("reports a file that does not hold an object, or does not map projects to lists", () => {
  const write = (text: string) => writeFileSync(join(process.env.COMET_HOME!, "plugins.json"), text)
  for (const text of ["null", "[]", '"newrelic"']) {
    write(text)
    expect(() => pluginsOn("/work/chatwoot")).toThrow("must hold an object")
  }
  for (const projects of ["null", "[]", '"support"']) {
    write(`{ "projects": ${projects} }`)
    expect(() => pluginsOn("/work/chatwoot")).toThrow("must map projects to lists")
  }
})

test("turns a plugin on and off everywhere, leaving the others as they are", () => {
  turnOn({ everywhere: ["newrelic"] })
  setPluginOn("support", true)
  setPluginOn("support", true)
  expect(whereOn("support")).toEqual({ everywhere: true, projects: [] })
  expect(pluginsOn("/work/elsewhere")).toEqual(["newrelic", "support"])
  setPluginOn("support", false)
  expect(pluginsOn("/work/elsewhere")).toEqual(["newrelic"])
})

test("turns a plugin on in a project under the key it is saved under, or under ~ when new, and drops a project left empty", () => {
  turnOn({ projects: { "~/work/chatwoot/": ["other"] } })
  const chatwoot = join(homedir(), "work/chatwoot")
  setPluginOn("support", true, chatwoot)
  setPluginOn("support", true, join(homedir(), "work/new"))
  setPluginOn("support", true, homedir())
  setPluginOn("support", true, "/work/outside")
  expect(readConfig()).toEqual({ projects: { "~/work/chatwoot/": ["other", "support"], "~/work/new": ["support"], "~": ["support"], "/work/outside": ["support"] }, everywhere: [] })
  expect(whereOn("support")).toEqual({ everywhere: false, projects: [chatwoot, join(homedir(), "work/new"), homedir(), "/work/outside"] })
  expect(whereOn("other")).toEqual({ everywhere: false, projects: [chatwoot] })
  expect(pluginsOn(homedir())).toEqual(["support"])
  expect(pluginProjects()).toEqual([chatwoot, join(homedir(), "work/new"), homedir(), "/work/outside"])

  setPluginOn("support", false, chatwoot)
  setPluginOn("support", false, "/work/outside")
  expect(readConfig().projects).toEqual({ "~/work/chatwoot/": ["other"], "~/work/new": ["support"], "~": ["support"] })
})

test("a worktree has the plugins of its project, however the project was opened, and a change there is the project's", () => {
  const { repo, worktree } = repoWithWorktree(), link = join(tempFolder("link"), "web")
  symlinkSync(realpathSync(repo.dir), link)
  turnOn({ projects: { [link]: ["support"], [join(link, "app")]: ["notes"] } })
  expect(pluginsOn(worktree)).toEqual(["support"])
  expect(pluginsOn(join(worktree, "app"))).toEqual(["notes"])
  setPluginOn("newrelic", true, worktree)
  setPluginOn("support", false, worktree)
  expect(readConfig().projects).toEqual({ [link]: ["newrelic"], [join(link, "app")]: ["notes"] })
  const other = repoWithWorktree()
  setPluginOn("support", true, other.worktree)
  expect(whereOn("support").projects.map((dir) => realpathSync(dir))).toEqual([realpathSync(other.repo.dir)])
})

test("a plugin turned on in a worktree by an earlier Comet stays on there, until it is turned off there", () => {
  const { repo, worktree } = repoWithWorktree()
  turnOn({ projects: { [worktree]: ["support", "notes"] } })
  expect(pluginsOn(worktree)).toEqual(["support", "notes"])
  expect(pluginsOn(repo.dir)).toEqual([])
  setPluginOn("support", false, worktree)
  expect(readConfig().projects).toEqual({ [worktree]: ["notes"] })
})

test("forgets a plugin everywhere it is on, and writes no file when there is none", () => {
  rmSync(join(process.env.COMET_HOME!, "plugins.json"), { force: true })
  forgetPlugin("support")
  expect(existsSync(join(process.env.COMET_HOME!, "plugins.json"))).toBe(false)

  turnOn({ everywhere: ["support", "newrelic"], projects: { "/work/a": ["support"], "/work/b": ["support", "other"] } })
  forgetPlugin("support")
  expect(readConfig()).toEqual({ everywhere: ["newrelic"], projects: { "/work/b": ["other"] } })
})

test("names no project for a broken file", () => {
  writeFileSync(join(process.env.COMET_HOME!, "plugins.json"), "{ not json")
  expect(pluginProjects()).toEqual([])
})

test("rejects invalid plugin names before writing plugins.json", () => {
  turnOn({ everywhere: ["newrelic"] })
  for (const bad of ["../bad", "BadName", "my.plugin"]) {
    expect(() => setPluginOn(bad, true)).toThrow("is not a plugin name")
    expect(() => forgetPlugin(bad)).toThrow("is not a plugin name")
  }
  expect(readConfig()).toEqual({ everywhere: ["newrelic"] })
})

const readConfig = () => JSON.parse(readFileSync(join(process.env.COMET_HOME!, "plugins.json"), "utf8"))
