import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { FAKE_OPTIONS } from "./test-agent"
import { ModelCache } from "./models"

afterEach(() => mock.restore())

const MODES = ["default", "acceptEdits", "auto"] as const

test("lists the account's default first, then each model, and learns thinking levels as models are selected", () => {
  const path = join(tempFolder("antigravity-models"), "models.json")
  const cache = new ModelCache(() => path)
  expect(cache.options()).toEqual([{ value: "default", label: "Default", description: "", efforts: [], fast: false, permissionModes: MODES }])

  expect(cache.learn(FAKE_OPTIONS, true)).toEqual([
    { value: "default", label: "Default", description: "", runs: "Gemini Pro", efforts: ["low", "high"], defaultEffort: "high", fast: false, permissionModes: MODES },
    { value: "gemini-pro", label: "Gemini Pro", description: "Google's best", efforts: ["low", "high"], defaultEffort: "high", fast: false, permissionModes: MODES },
    { value: "claude-sonnet", label: "Claude Sonnet", description: "", efforts: [], fast: false, permissionModes: MODES },
  ])

  const sonnet = FAKE_OPTIONS.map((option) => (option.id === "model" ? { ...option, currentValue: "claude-sonnet" } : { ...option, currentValue: "max", options: [{ value: "max", name: "Max" }] }))
  const learned = cache.learn(sonnet, false)
  expect(learned[0]).toMatchObject({ runs: "Gemini Pro", efforts: ["low", "high"], defaultEffort: "high" })
  expect(learned[2]).toMatchObject({ value: "claude-sonnet", efforts: ["max"], defaultEffort: "max" })
  const switched = FAKE_OPTIONS.map((option) => (option.id === "model" ? { ...option, currentValue: "gemini-pro" } : { ...option, currentValue: "low" }))
  expect(cache.learn(switched, false)[1]).toMatchObject({ value: "gemini-pro", defaultEffort: "high" })
  expect(cache.learn([], false)).toEqual(learned)
})

test("is complete once every model it lists has told its thinking levels, also one that has none", () => {
  const path = join(tempFolder("antigravity-models"), "models.json"), cache = new ModelCache(() => path), [model] = FAKE_OPTIONS
  expect(cache.complete).toBe(false)
  cache.learn(FAKE_OPTIONS, true)
  expect(cache.complete).toBe(false)
  cache.learn([{ ...model!, currentValue: "claude-sonnet" }], false)
  expect([cache.complete, new ModelCache(() => path).complete]).toEqual([true, true])
})

test("names no default before a session opens, and gives a model without thinking levels none", () => {
  const path = join(tempFolder("antigravity-models"), "models.json")
  const cache = new ModelCache(() => path)
  const [model] = FAKE_OPTIONS
  expect(cache.learn([{ ...model!, currentValue: false }], true)).toEqual([{ value: "default", label: "Default", description: "", efforts: [], fast: false, permissionModes: MODES }])

  expect(cache.learn([{ ...model!, currentValue: "claude-sonnet" }], false)).toEqual([
    { value: "default", label: "Default", description: "", efforts: [], fast: false, permissionModes: MODES },
    { value: "gemini-pro", label: "Gemini Pro", description: "Google's best", efforts: [], fast: false, permissionModes: MODES },
    { value: "claude-sonnet", label: "Claude Sonnet", description: "", efforts: [], fast: false, permissionModes: MODES },
  ])
})

test("adds the id to a model whose name repeats an earlier one, and lists a repeated id once", () => {
  const path = join(tempFolder("antigravity-models"), "models.json")
  const cache = new ModelCache(() => path)
  const [model] = FAKE_OPTIONS
  const options = [{ value: "gemini-pro", name: "Gemini Pro" }, { value: "gemini-pro-preview", name: "Gemini Pro" }, { value: "gemini-pro", name: "Gemini Pro" }]
  const labels = cache.learn([{ ...model!, options }], true).map((option) => [option.value, option.label])
  expect(labels).toEqual([
    ["default", "Default"],
    ["gemini-pro", "Gemini Pro"],
    ["gemini-pro-preview", "Gemini Pro (gemini-pro-preview)"],
  ])
})

test("offers Auto only once a session listed agy's auto mode, and keeps the modes with the models", () => {
  const path = join(tempFolder("antigravity-models"), "models.json")
  const cache = new ModelCache(() => path)
  expect(cache.modes()).toBeUndefined()
  cache.learn(FAKE_OPTIONS, true)
  const without = cache.learnModes(["default", "accept-edits"])
  expect(without.map((option) => option.permissionModes)).toEqual([["default", "acceptEdits"], ["default", "acceptEdits"], ["default", "acceptEdits"]])
  expect(new ModelCache(() => path).learn(FAKE_OPTIONS, false)[0]?.permissionModes).toEqual(["default", "acceptEdits"])
  expect(cache.learnModes(["default", "accept-edits", "auto"])[0]?.permissionModes).toEqual(MODES)
})

test("names a model as the picker does, with or without the effort agy adds to its id", () => {
  const path = join(tempFolder("antigravity-model-names"), "models.json"), cache = new ModelCache(() => path)
  const choice = (value: string, name: string) => ({ value, name })
  const model = { ...FAKE_OPTIONS[0]!, currentValue: "gemini-4-neon", options: [choice("gemini-4-neon", "Gemini Neon"), choice("gemini-4-carbon", "Gemini Carbon"), choice("orchestrator-neon", "Orchestrator"), choice("orchestrator", "Orchestrator"), choice("helium-high", "Helium High")] }
  const thought = { ...FAKE_OPTIONS[1]!, options: ["low", "high", "xhigh"].map((effort) => choice(effort, effort)) }
  const options = cache.learn([model, thought], true)
  for (const { value, label } of options.slice(1)) expect(cache.name(value)).toBe(label)
  expect(["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-carbon-low", "orchestrator-neon-high"].map(cache.name)).toEqual(["Gemini Neon", "Gemini Neon", "Gemini Carbon", "Orchestrator"])
  expect(["gemini-4-neon-lite", "gemini-worker", "worker-high"].map(cache.name)).toEqual(["gemini-4-neon-lite", "gemini-worker", "worker-high"])
})

test("reuses its in-memory cache across repeated reads and reloads when path changes", () => {
  const dir = tempFolder("antigravity-models-cache")
  let current = join(dir, "one.json")
  const first = new ModelCache(() => current)
  first.learn(FAKE_OPTIONS, true)

  const second = new ModelCache(() => current)
  const readSpy = spyOn(fs, "readFileSync")
  expect(second.options().length).toBeGreaterThan(1)
  expect(second.modes()).toBeUndefined()
  expect(second.options().length).toBeGreaterThan(1)
  expect(readSpy).toHaveBeenCalledTimes(1)

  const alt = join(dir, "two.json")
  new ModelCache(() => alt).learnModes(["default"])
  current = alt
  expect(second.modes()).toEqual(["default"])
  expect(readSpy).toHaveBeenCalledTimes(2)
})
