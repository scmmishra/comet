import { expect, test } from "bun:test"
import type { DriverHost } from "../../engine/driver"
import { Agents } from "../../engine/registry"
import { LoopStore } from "../../engine/store"
import { until } from "../../test-support"
import { claudeAgent } from "./index"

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

test("declares native-restore-files capability in features without driver flag duplication", () => {
  const host = { publish: () => {}, compactIdle: () => false } as unknown as DriverHost
  const agent = claudeAgent(host)
  expect(agent.features).toContain("native-restore-files")
  expect("nativeRestoreFiles" in agent).toBe(false)
})

test("a session that finds the account signed out tells Settings so", async () => {
  const published: unknown[] = []
  const host = { publish: (change: unknown) => void published.push(change), compactIdle: () => false } as unknown as DriverHost
  const agent = claudeAgent(host)
  const session = agent.open("/work/app", () => {}, { settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} })
  ;(session as unknown as { options: { onSignedOut: () => void } }).options.onSignedOut()
  expect(published).toEqual([{ state: "signed-out", problem: "Run `claude` in a terminal to sign in." }])

  ;(session as unknown as { options: { onRateLimit: (info: unknown) => void } }).options.onRateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.4 })
  const seeded = claudeAgent(host, {
    probe: async (_dir, read) =>
      read({
        initializationResult: async () => ({ models: [], account: { email: "a@example.com" } }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 25, resets_at: null } } }),
      } as never),
  })
  await seeded.refreshUsage()
  expect(published.at(-1)).toEqual({ usage: { windows: [{ id: "five_hour", label: "Session", percent: 25 }] } })
  const s2 = seeded.open("/work/app", () => {}, { settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} })
  ;(s2 as unknown as { options: { onSignedOut: () => void } }).options.onSignedOut()
  expect(published).toContainEqual({ usage: undefined })
})

test("skips refreshUsage when signed out", async () => {
  let probes = 0
  const host = { publish: () => {}, compactIdle: () => false } as unknown as DriverHost
  const unanswered = claudeAgent(host, {
    probe: async () => {
      probes++
      return undefined as never
    },
  })
  await unanswered.inspect()
  expect(probes).toBe(1)
  await unanswered.refreshUsage()
  expect(probes).toBe(2)

  let signedOutProbes = 0
  const signedOut = claudeAgent(host, {
    probe: async () => {
      signedOutProbes++
      return undefined as never
    },
  })
  const session = signedOut.open("/work/app", () => {}, { settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} })
  ;(session as unknown as { options: { onSignedOut: () => void } }).options.onSignedOut()
  await signedOut.refreshUsage()
  expect(signedOutProbes).toBe(0)
  ;(session as unknown as { options: { onRateLimit: (info: unknown) => void } }).options.onRateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.2 })
  await signedOut.refreshUsage()
  expect(signedOutProbes).toBe(1)
})

test("recovers Claude usage after a terminal sign-in once signedOutInspectMs elapses", async () => {
  let signedIn = false, probes = 0
  const published: unknown[] = []
  const store = new LoopStore(":memory:")
  try {
    const agents = new Agents(
      (m) => published.push(m),
      { coreVersion: "0.0.0", compactIdle: () => false },
      {
        claude: (host) =>
          claudeAgent(host, {
            probe: async (_dir, read) => {
              probes++
              return read({
                initializationResult: async () => ({ models: [], account: signedIn ? { email: "ada@example.com" } : { tokenSource: "none" } }),
                usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
                  rate_limits_available: true,
                  rate_limits: { five_hour: { utilization: 35, resets_at: null } },
                }),
              } as never)
            },
          }),
      },
      { store, signedOutInspectMs: 30 },
    )
    agents.send(() => {})
    await until(() => agents.info("claude")?.state === "signed-out")
    expect(probes).toBe(1)

    agents.refreshUsage()
    await Bun.sleep(10)
    expect(probes).toBe(1)

    signedIn = true
    await Bun.sleep(35)
    agents.refreshUsage()
    await until(() => agents.info("claude")?.state === "ready" && agents.info("claude")?.usage?.windows[0]?.percent === 35)
    expect(probes).toBe(3)
    agents.close()
  } finally {
    store.close()
  }
})
