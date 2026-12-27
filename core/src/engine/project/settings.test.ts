import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DEFAULT_SETTINGS, PERMISSION_MODES, type SettingsChange } from "@comet/protocol"
import { loadSettings, saveSettings, updateSettings } from "./settings"
import { tempFolder, useTempHome } from "../../test-support"

useTempHome()
const settingsPath = () => join(process.env.COMET_HOME!, "settings.json")

test("starts from the defaults and keeps a change across a reload", () => {
  expect(loadSettings()).toEqual(DEFAULT_SETTINGS)
  const changed = updateSettings(DEFAULT_SETTINGS, { appearance: { theme: "light", colorTheme: "verdigris", fontSize: 15 }, threads: { agent: "codex" }, agent: { id: "codex", defaults: { model: "gpt-6-astra", effort: "ultra" } } })
  saveSettings(changed)
  expect(loadSettings()).toEqual({
    ...DEFAULT_SETTINGS,
    appearance: { ...DEFAULT_SETTINGS.appearance, theme: "light", colorTheme: "verdigris", fontSize: 15 },
    threads: { ...DEFAULT_SETTINGS.threads, agent: "codex" },
    agents: { ...DEFAULT_SETTINGS.agents, codex: { model: "gpt-6-astra", effort: "ultra", permissionMode: "auto" } },
  })
  rmSync(settingsPath())
})

test("saves every mode so that it loads again, and plan so that a Comet from before it reads Supervised", () => {
  const onDisk = () => JSON.parse(readFileSync(settingsPath(), "utf8")).agents.claude
  for (const permissionMode of PERMISSION_MODES) {
    saveSettings(updateSettings(DEFAULT_SETTINGS, { agent: { id: "claude", defaults: { permissionMode } } }))
    expect(loadSettings().agents.claude).toEqual({ model: "default", permissionMode })
    expect(onDisk().permissionMode).toBe(permissionMode === "plan" ? "default" : permissionMode)
  }
  const claudeFrom = (saved: object) => { writeFileSync(settingsPath(), JSON.stringify({ agents: { claude: { model: "default", ...saved } } })); return loadSettings().agents.claude.permissionMode }
  expect(claudeFrom({ permissionMode: "plan" })).toBe("plan")
  // An older Comet that keeps the mark, but was set to another mode.
  expect(claudeFrom({ permissionMode: "auto", plan: true })).toBe("auto")
  expect(claudeFrom({ permissionMode: "default", plan: "yes" })).toBe("default")
  rmSync(settingsPath())
})

test("null clears an optional field and cannot clear a required one", () => {
  const high = updateSettings(DEFAULT_SETTINGS, { agent: { id: "claude", defaults: { effort: "high" } } })
  expect(high.agents.claude.effort).toBe("high")
  expect(updateSettings(high, { agent: { id: "claude", defaults: { effort: null } } }).agents.claude).toEqual({ model: "default", permissionMode: "auto" })
  expect(() => updateSettings(DEFAULT_SETTINGS, { appearance: { theme: null as never } })).toThrow()
})

test("refuses values Comet cannot use", () => {
  expect(() => updateSettings(DEFAULT_SETTINGS, { appearance: { theme: "blue" as never } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { appearance: { colorTheme: "solarized" as never } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { appearance: { fontSize: 40 } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { agent: { id: "claude", defaults: { effort: " " } } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { agent: { id: "claude", defaults: { permissionMode: "dontAsk" as never } } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { agent: { id: "cursor" as never, defaults: {} } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { threads: { agent: "cursor" as never } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { project: { dir: "/work/comet", settings: { color: "teal" as never } } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { project: { dir: "/work/comet", settings: { icon: "../secret.png" } } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { project: { dir: "/work/comet", settings: { icon: "/work/comet/logo.svg" } } })).toThrow()
  expect(() => updateSettings(DEFAULT_SETTINGS, { project: { dir: "work/comet", settings: {} } })).toThrow()
})

test("takes a font size only as a whole number in its range", () => {
  const size = (fontSize: number) => updateSettings(DEFAULT_SETTINGS, { appearance: { fontSize } }).appearance.fontSize
  expect([size(11), size(20)]).toEqual([11, 20])
  expect(() => size(10)).toThrow()
  expect(() => size(21)).toThrow()
  expect(() => size(14.5)).toThrow()
})

test("keeps a font's name without the spaces around it", () => {
  const next = updateSettings(DEFAULT_SETTINGS, { appearance: { uiFont: " Inter ", codeFont: " JetBrains Mono " } })
  expect(next.appearance).toMatchObject({ uiFont: "Inter", codeFont: "JetBrains Mono" })
})

test("keeps a project's settings without blank fields", () => {
  const dir = tempFolder("project")
  const next = updateSettings(DEFAULT_SETTINGS, { project: { dir, settings: { name: " Comet ", color: "blue", icon: "./assets/logo.svg" } } })
  expect(next.projects[dir]).toEqual({ name: "Comet", color: "blue", icon: "assets/logo.svg" })
  expect(updateSettings(next, { project: { dir, settings: { name: "" } } }).projects[dir]).toEqual({})
})

test("merges a change of a project's fields, and replaces its settings when it gets them whole", () => {
  const dir = "/work/comet", other = "/work/desk"
  const saved = { ...DEFAULT_SETTINGS, projects: { [dir]: { name: "Comet", color: "blue", icon: "logo.svg" }, [other]: { name: "Desk" } } } as const
  const change = (project: SettingsChange["project"]) => updateSettings(saved, { project }).projects
  expect(change({ dir, merge: { color: "red" } })).toEqual({ [dir]: { name: "Comet", color: "red", icon: "logo.svg" }, [other]: { name: "Desk" } })
  expect(change({ dir, merge: { name: null } })[dir]).toEqual({ color: "blue", icon: "logo.svg" })
  expect(change({ dir, merge: { name: " ", icon: null } })[dir]).toEqual({ color: "blue" })
  expect(change({ dir, merge: {} })[dir]).toEqual(saved.projects[dir])
  expect(change({ dir: "/work/rune", merge: { name: "Rune", icon: null } })).toEqual({ ...saved.projects, "/work/rune": { name: "Rune" } })
  expect(change({ dir, settings: { color: "red" } })).toEqual({ [dir]: { color: "red" }, [other]: { name: "Desk" } })
  expect(() => change({ dir, merge: { icon: "../secret.png" } })).toThrow()
  expect(() => change({ dir: "work/comet", merge: {} })).toThrow()
})

test("falls back to the default for a broken saved value, of any type", () => {
  mkdirSync(dirname(settingsPath()), { recursive: true })
  writeFileSync(
    settingsPath(),
    JSON.stringify({
      appearance: { theme: "neon", fontSize: 13, uiFont: 3, codeFont: 3 },
      agents: { codex: "gpt", claude: { model: 3, permissionMode: "dontAsk" } },
      threads: { agent: "cursor", compactIdle: "yes" },
      projects: { "/work/comet": null, "/work/desk": { name: 3, icon: 3 }, "/work/rune": { icon: "/etc/logo.svg" } },
    }),
  )
  expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, appearance: { ...DEFAULT_SETTINGS.appearance, fontSize: 13 }, projects: { "/work/comet": {}, "/work/desk": {}, "/work/rune": {} } })
  rmSync(settingsPath())
})

test("reads settings saved when Comet ran only Claude Code", () => {
  writeFileSync(settingsPath(), JSON.stringify({ claude: { model: "opus", effort: "high", permissionMode: "default", followUp: "queue", compactIdle: true } }))
  expect(loadSettings()).toEqual({
    ...DEFAULT_SETTINGS,
    threads: { agent: "claude", followUp: "queue", compactIdle: true },
    agents: { ...DEFAULT_SETTINGS.agents, claude: { model: "opus", effort: "high", permissionMode: "default" } },
  })
  rmSync(settingsPath())
})
