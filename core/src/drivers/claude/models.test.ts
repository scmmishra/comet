import { expect, test } from "bun:test"
import { claudeAccount, defaultEfforts, modelLabel, modelOptions, sdkEffort } from "./models"

test("keeps each model's effort levels and default, and none for a model without effort", () => {
  const options = modelOptions([
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "Complex work", supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsAutoMode: true },
    { value: "claude-haiku-4-5", resolvedModel: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "Quick answers", supportedEffortLevels: ["low"] },
  ], new Map([["default", "high"]]))
  expect(options).toEqual([
    { value: "default", label: "Default", description: "Complex work", runs: "Opus 5.5", efforts: ["low", "high"], defaultEffort: "high", fast: false, permissionModes: ["plan", "default", "acceptEdits", "auto", "bypassPermissions"] },
    { value: "claude-haiku-4-5", label: "Haiku 4.5", description: "Quick answers", efforts: [], fast: false, permissionModes: ["plan", "default", "acceptEdits", "bypassPermissions"], older: true },
  ])
})

test("names a model that runs, and leaves an id of another shape as it is", () => {
  expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5")
  expect(modelLabel("claude-haiku-5-20260101")).toBe("Haiku 5")
  expect(modelLabel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5")
  expect(modelLabel("claude-opus-4-6[1m]")).toBe("Opus 4.6")
  expect(modelLabel("claude-sonnet-4-5@20250929")).toBe("Sonnet 4.5")
  expect(modelLabel("claude-sonnet-4@20250514")).toBe("Sonnet 4")
  for (const id of ["opus", "claude-3-7-sonnet", "us.anthropic.claude-opus-4-6-v1"]) expect(modelLabel(id)).toBe(id)
})

test("reads the signed-in account, and none when Claude Code is not signed in", () => {
  expect(claudeAccount({ email: "ada@example.com", subscriptionType: "max", apiProvider: "firstParty" })).toEqual({ email: "ada@example.com", plan: "max" })
  expect(claudeAccount({ apiKeySource: "ANTHROPIC_API_KEY" })).toEqual({ method: "an API key from ANTHROPIC_API_KEY" })
  expect(claudeAccount({ tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" })).toEqual({ method: "an API key from ANTHROPIC_API_KEY" })
  expect(claudeAccount({ apiProvider: "bedrock" })).toEqual({ method: "bedrock" })
  expect(claudeAccount({ tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" })).toBeUndefined()
  expect(claudeAccount({ tokenSource: "none", apiKeySource: "none" })).toBeUndefined()
})

test("reads an account signed in with a token, or one that says nothing, as signed in", () => {
  expect(claudeAccount({ tokenSource: "ANTHROPIC_AUTH_TOKEN", apiKeySource: "none", apiProvider: "firstParty" })).toEqual({})
  expect(claudeAccount({ apiProvider: "firstParty" })).toEqual({})
  expect(claudeAccount(undefined)).toEqual({})
})

test("reads each effort model's default effort, and skips a model whose reading fails", async () => {
  const set: (string | undefined)[] = []
  const efforts: Record<string, string | null> = { default: "high", "claude-opus-4-8": null }
  let current: string | undefined
  const running = {
    setModel: async (model?: string) => {
      set.push(model)
      current = model ?? "default"
    },
    getSettings: async () => {
      if (current === "claude-sonnet-5-5") throw new Error("no settings")
      return { applied: { effort: efforts[current!] } }
    },
  }
  const models = [
    { value: "default", displayName: "Default", description: "", supportsEffort: true },
    { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "" },
    { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportsEffort: true },
    { value: "claude-opus-4-8", displayName: "Opus 4.8", description: "", supportsEffort: true },
  ]
  expect(await defaultEfforts(running as never, models)).toEqual(new Map([["default", "high"]]))
  expect(set).toEqual([undefined, "claude-sonnet-5-5", "claude-opus-4-8"])
  expect(sdkEffort("high")).toBe("high")
})

test("shows the account's organization", () => {
  expect(claudeAccount({ email: "ada@example.com", organization: "Analytical Engines" })).toEqual({ email: "ada@example.com", organization: "Analytical Engines" })
})
