import { expect, test } from "bun:test"
import { DEFAULT_MODEL, type PermissionMode } from "@comet/protocol"
import { ModelCatalog, modelName, modelOptions, turnModel } from "./models"
import type { CodexConfig, CodexModel } from "./protocol"
import { AppServer } from "./server"
import { fakeAppServer, MODELS } from "./test-app-server"

const MODES: PermissionMode[] = ["default", "acceptEdits", "auto", "bypassPermissions"]

test("reads Codex's models page by page, once, and again after a failed read", async () => {
  const codex = fakeAppServer()
  const [first, second, third] = MODELS
  codex.answer("model/list", ({ cursor }: { cursor?: string }) => (cursor === "page-2" ? { data: [third], nextCursor: null } : { data: [first, second], nextCursor: "page-2" }))
  const catalog = new ModelCatalog(new AppServer(codex.launch))
  expect(await catalog.get()).toEqual(MODELS)
  expect(await catalog.get()).toEqual(MODELS)
  expect(codex.sent("model/list")).toEqual([{}, { cursor: "page-2" }])
  codex.answer("model/list", () => {
    throw new Error("Not signed in")
  })
  expect(await catalog.read().catch((error: Error) => error.message)).toBe("Not signed in")
  expect(await catalog.get()).toEqual([])
  codex.answer("model/list", { data: [first], nextCursor: null })
  expect(await catalog.get()).toEqual([first])
  expect(codex.sent("model/list")).toHaveLength(5)
})

test("lists Codex's default first, then every model Codex shows", () => {
  expect(modelOptions(MODELS)).toEqual([
    { value: DEFAULT_MODEL, label: "Default", runs: "GPT-6.1-Sol", description: "GPT-6.1-Sol model", efforts: ["low", "high"], defaultEffort: "low", fast: true, permissionModes: MODES },
    { value: "gpt-6.1-sol", label: "GPT-6.1-Sol", description: "GPT-6.1-Sol model", efforts: ["low", "high"], defaultEffort: "low", fast: true, permissionModes: MODES },
    { value: "gpt-6-luna", label: "GPT-6-Luna", description: "GPT-6-Luna model", efforts: ["low", "high"], defaultEffort: "high", fast: false, permissionModes: MODES },
  ])
  const [, luna] = MODELS
  expect(modelOptions([{ ...luna!, serviceTiers: [{ id: "flex" }] }])).toEqual([expect.objectContaining({ value: "gpt-6-luna", fast: false })])
})

test("describes Default by the model in Codex's config, which it runs", () => {
  expect(modelOptions(MODELS, { model: "gpt-6-luna" })[0]).toEqual({ value: DEFAULT_MODEL, label: "Default", runs: "GPT-6-Luna", description: "GPT-6-Luna model", efforts: ["low", "high"], defaultEffort: "high", fast: false, permissionModes: MODES })
  expect(modelOptions(MODELS, { model: "gpt-7" })[0]).toMatchObject({ value: DEFAULT_MODEL, label: "Default", runs: "gpt-7", description: "The model set in Codex's config" })
})

test("shows the effort in Codex's config on Default when its model takes it, as a turn on Default runs", () => {
  const efforts = (config: CodexConfig) => modelOptions(MODELS, config).map((o) => o.defaultEffort)
  expect(efforts({ model_reasoning_effort: "high" })).toEqual(["high", "low", "high"])
  expect(efforts({ model: "gpt-6-luna", model_reasoning_effort: "low" })).toEqual(["low", "low", "high"])
  expect(efforts({ model: "gpt-7", model_reasoning_effort: "high" })).toEqual(["high", "low", "high"])
  expect(efforts({ model_reasoning_effort: "xhigh" })).toEqual(["low", "low", "high"])
})

test("says which models run Fast when a tab picks no speed", () => {
  const speeds = (models: readonly CodexModel[], config?: CodexConfig) => modelOptions(models, config).map((o) => [o.value, o.defaultFast])
  const none = [["default", undefined], ["gpt-6.1-sol", undefined], ["gpt-6-luna", undefined]]
  expect(speeds(MODELS)).toEqual(none)
  for (const service_tier of ["fast", "priority"]) expect(speeds(MODELS, { service_tier })).toEqual([["default", true], ["gpt-6.1-sol", true], ["gpt-6-luna", undefined]])
  for (const service_tier of ["default", "flex"]) expect(speeds(MODELS, { service_tier })).toEqual(none)
  const tiered = [{ ...MODELS[0]!, defaultServiceTier: "priority" }]
  expect(speeds(tiered)).toEqual([["default", true], ["gpt-6.1-sol", true]])
  expect(speeds(tiered, { model: "gpt-7" })).toEqual([["default", undefined], ["gpt-6.1-sol", true]])
  expect(speeds(tiered, { service_tier: "default" })).toEqual([["default", undefined], ["gpt-6.1-sol", undefined]])
})

test("names the model, effort and speed of every turn, so a tab set back to Default runs the default", () => {
  const settings = { agent: "codex" as const, permissionMode: "default" as const }
  expect(turnModel(MODELS, { ...settings, model: DEFAULT_MODEL })).toEqual({ model: "gpt-6.1-sol", effort: "low", serviceTier: null })
  expect(turnModel(MODELS, { ...settings, model: "gpt-6-luna", effort: "low", fast: true })).toEqual({ model: "gpt-6-luna", effort: "low", serviceTier: "priority" })
  expect(turnModel(MODELS, { ...settings, model: "gpt-6-luna" })).toEqual({ model: "gpt-6-luna", effort: "high", serviceTier: null })
  expect(turnModel([], { ...settings, model: DEFAULT_MODEL })).toEqual({ serviceTier: null })
  expect(turnModel([], { ...settings, model: "gpt-7" })).toEqual({ model: "gpt-7", serviceTier: null })
})

test("runs Default on the model and effort in Codex's config, and a tab with no speed at the config's or the model's", () => {
  const settings = { agent: "codex" as const, permissionMode: "default" as const }
  const config = { model: "gpt-6-luna", model_reasoning_effort: "low", service_tier: "fast" }
  expect(turnModel(MODELS, { ...settings, model: DEFAULT_MODEL }, config)).toEqual({ model: "gpt-6-luna", effort: "low", serviceTier: "priority" })
  expect(turnModel(MODELS, { ...settings, model: "gpt-6.1-sol", fast: false }, config)).toEqual({ model: "gpt-6.1-sol", effort: "low", serviceTier: null })
  expect(turnModel(MODELS, { ...settings, model: "gpt-6-luna", effort: "high" }, { service_tier: "flex" })).toEqual({ model: "gpt-6-luna", effort: "high", serviceTier: "flex" })
  expect(turnModel(MODELS, { ...settings, model: DEFAULT_MODEL }, { model: "gpt-7", model_reasoning_effort: "high" })).toEqual({ model: "gpt-7", effort: "high", serviceTier: null })
  const tiered = [{ ...MODELS[0]!, defaultServiceTier: "priority" }]
  expect(turnModel(tiered, { ...settings, model: DEFAULT_MODEL }, {})).toEqual({ model: "gpt-6.1-sol", effort: "low", serviceTier: "priority" })
  expect(turnModel(tiered, { ...settings, model: DEFAULT_MODEL, fast: false }, {})).toEqual({ model: "gpt-6.1-sol", effort: "low", serviceTier: null })
})

test("names a model by its display name, and leaves an unknown id as it is", () => {
  expect(modelName(MODELS, "gpt-6-luna")).toBe("GPT-6-Luna")
  expect(modelName(MODELS, "gpt-7")).toBe("gpt-7")
})
