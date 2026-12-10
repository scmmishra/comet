import { expect, test } from "bun:test"
import type { DriverHost } from "../../engine/driver"
import { claudeAgent } from "./index"

// The agent looks for Claude Code before it reads the account. The fake probe never runs it.
process.env.COMET_CLAUDE ||= "/usr/bin/true"

test("reads the account without claude.ai's connectors, which it has no use for", async () => {
  const probes: unknown[] = []
  const host = { publish: () => {}, compactIdle: () => false } as unknown as DriverHost
  await claudeAgent(host, {
    probe: async (_dir, _read, options) => {
      probes.push(options)
      return true as never
    },
  }).inspect()
  expect(probes).toEqual([{ skipConnectors: true }])
})

test("a session that finds the account signed out tells Settings so", () => {
  const published: unknown[] = []
  const host = { publish: (change: unknown) => void published.push(change), compactIdle: () => false } as unknown as DriverHost
  const session = claudeAgent(host).open("/work/app", () => {}, { settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} })
  // The session calls this when Claude Code could not authenticate a request. Its own test covers when.
  ;(session as unknown as { options: { onSignedOut: () => void } }).options.onSignedOut()
  expect(published).toEqual([{ state: "signed-out", problem: "Run `claude` in a terminal to sign in." }])
})
