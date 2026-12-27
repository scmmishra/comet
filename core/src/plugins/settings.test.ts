import { expect, test } from "bun:test"
import type { PluginSetting } from "@comet/protocol"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { until, useTempHome } from "../test-support"
import { forgetPluginSettings, hasPluginSettings, missingSettings, pluginSettingsFile, pluginSettingsFolder, pluginSettingValues, savePluginSetting } from "./settings"
import { harness, installPlugin, turnOn } from "./test-plugins"

useTempHome()

const SETTINGS: PluginSetting[] = [
  { key: "repo", title: "Repository", type: "string", required: true },
  { key: "base", title: "Base branch", type: "string", default: "develop" },
  { key: "drafts", title: "Show drafts", type: "boolean", default: false },
  { key: "sort", title: "Sort", type: "select", options: ["updated", "created"], default: "updated" },
]

test("saves settings checked against the manifest, and falls back to defaults", () => {
  expect(pluginSettingValues("prs", SETTINGS)).toEqual({ base: "develop", drafts: false, sort: "updated" })
  expect(missingSettings(SETTINGS, pluginSettingValues("prs", SETTINGS)).map((setting) => setting.key)).toEqual(["repo"])

  savePluginSetting("prs", SETTINGS, "repo", "chatwoot/chatwoot")
  savePluginSetting("prs", SETTINGS, "drafts", true)
  expect(pluginSettingValues("prs", SETTINGS)).toEqual({ repo: "chatwoot/chatwoot", base: "develop", drafts: true, sort: "updated" })
  expect(missingSettings(SETTINGS, pluginSettingValues("prs", SETTINGS))).toEqual([])

  expect(() => savePluginSetting("prs", SETTINGS, "sort", "oldest")).toThrow("Sort must be a value that is one of updated, created.")
  expect(() => savePluginSetting("prs", SETTINGS, "drafts", "yes")).toThrow("is true or false")
  expect(() => savePluginSetting("prs", SETTINGS, "repo", "a\nb")).toThrow("is one line")
  expect(() => savePluginSetting("prs", SETTINGS, "nope", "x")).toThrow("prs has no setting named nope. It has repo, base, drafts, sort.")
  expect(() => savePluginSetting("bare", [], "nope", "x")).toThrow("bare has no setting named nope. It has none.")

  savePluginSetting("prs", SETTINGS, "base", "main")
  savePluginSetting("prs", SETTINGS, "base", "")
  expect(pluginSettingValues("prs", SETTINGS).base).toBe("develop")
  savePluginSetting("prs", SETTINGS, "sort", "created")
  savePluginSetting("prs", SETTINGS, "sort", "")
  expect(pluginSettingValues("prs", SETTINGS).sort).toBe("updated")
})

test("counts a required setting saved as empty text as missing", () => {
  mkdirSync(pluginSettingsFolder(), { recursive: true })
  writeFileSync(pluginSettingsFile("prs"), JSON.stringify({ repo: "" }))
  expect(missingSettings(SETTINGS, pluginSettingValues("prs", SETTINGS)).map((setting) => setting.key)).toEqual(["repo"])
})

test("reads a settings file that holds no object as empty, and a save replaces it", () => {
  mkdirSync(pluginSettingsFolder(), { recursive: true })
  for (const text of ["null", "[]", '"chatwoot"']) {
    writeFileSync(pluginSettingsFile("prs"), text)
    expect(pluginSettingValues("prs", SETTINGS)).toEqual({ base: "develop", drafts: false, sort: "updated" })
    savePluginSetting("prs", SETTINGS, "repo", "chatwoot/chatwoot")
    expect(pluginSettingValues("prs", SETTINGS).repo).toBe("chatwoot/chatwoot")
  }
})

test("keeps what the user saved until it is forgotten", () => {
  expect(hasPluginSettings("kept")).toBe(false)
  savePluginSetting("kept", SETTINGS, "repo", "chatwoot/chatwoot")
  expect(hasPluginSettings("kept")).toBe(true)
  forgetPluginSettings("kept")
  expect(hasPluginSettings("kept")).toBe(false)
  expect(pluginSettingValues("kept", SETTINGS).repo).toBeUndefined()
  forgetPluginSettings("kept")
})

test("a plugin reads its settings while setup runs, and its views redraw when one changes", async () => {
  installPlugin(
    "greeter",
    `import { definePlugin, Text } from "@comet/plugin"
export default definePlugin((comet) => {
  const first = comet.settings.get("greeting")
  comet.panel("main", { title: "Main", view: () => <Text>{first} then {comet.settings.get("greeting")}</Text> })
})
`,
  )
  const settings: PluginSetting[] = [{ key: "greeting", title: "Greeting", type: "string", default: "hello" }]
  writeFileSync(join(process.env.COMET_HOME!, "plugins", "greeter", "package.json"), JSON.stringify({ comet: { name: "greeter", api: "^0.2.0", settings } }))
  turnOn({ everywhere: ["greeter"] })
  const { plugins, layouts, settingsChanged, layout, textOf } = harness()
  await layouts.openPanel("tab-1", "greeter.main")
  const shown = () => textOf("greeter", layout("tab-1")!.panels[0]!.root)
  await until(() => shown() === "hello then hello")
  savePluginSetting("greeter", settings, "greeting", "hi")
  await settingsChanged("greeter")
  await until(() => shown() === "hello then hi")
  plugins.stop()
}, 20_000)

test("a plugin that could not start without a setting starts once its last missing one is saved", async () => {
  installPlugin(
    "needy",
    `import { definePlugin, Text } from "@comet/plugin"
export default definePlugin((comet) => {
  const where = ["repo", "team"].map((key) => { const value = comet.settings.get(key); if (!value) throw new Error("Needs " + key); return value }).join(" ")
  comet.card("main", { title: "Main", view: () => <Text>{where}</Text> })
})
`,
  )
  const settings: PluginSetting[] = ["repo", "team"].map((key) => ({ key, title: key, type: "string", required: true }))
  writeFileSync(join(process.env.COMET_HOME!, "plugins", "needy", "package.json"), JSON.stringify({ comet: { name: "needy", api: "^0.2.0", settings } }))
  turnOn({ everywhere: ["needy"] })
  const { plugins, layouts, settingsChanged, layout, textOf, errors } = harness()
  await layouts.send("tab-1")
  expect(errors()).toEqual(["The needy plugin could not start: Needs repo"])

  savePluginSetting("needy", settings, "repo", "web")
  await settingsChanged("needy")
  expect(errors()).toHaveLength(1)
  expect(layout("tab-1")!.cards).toEqual([])

  savePluginSetting("needy", settings, "team", "core")
  await settingsChanged("needy")
  await until(() => textOf("needy", layout("tab-1")!.cards[0]!.root) === "web core")
  expect(errors()).toHaveLength(1)
  plugins.stop()
}, 20_000)
