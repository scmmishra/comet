import { expect, mock, test } from "bun:test"
import type { AgentHost } from "../agent"

// The agent looks for Claude Code before it reads the account. The fake probe never runs it.
process.env.COMET_CLAUDE ||= "/usr/bin/true"

const probes: unknown[] = []
mock.module("./probe", () => ({
  probe: async (_dir: string, _read: unknown, options?: unknown) => {
    probes.push(options)
    return true
  },
}))
const { claudeAgent } = await import("./index")

test("reads the account without claude.ai's connectors, which it has no use for", async () => {
  const host = { publish: () => {}, compactIdle: () => false } as unknown as AgentHost
  await claudeAgent(host).inspect()
  expect(probes).toEqual([{ skipConnectors: true }])
})

test("a session that finds the account signed out tells Settings so", () => {
  const published: unknown[] = []
  const host = { publish: (change: unknown) => void published.push(change), compactIdle: () => false } as unknown as AgentHost
  const session = claudeAgent(host).open("/work/app", () => {}, { settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} })
  // The session calls this when Claude Code could not authenticate a request. Its own test covers when.
  ;(session as unknown as { options: { onSignedOut: () => void } }).options.onSignedOut()
  expect(published).toEqual([{ state: "signed-out", problem: "Run `claude` in a terminal to sign in." }])
})
