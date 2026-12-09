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
