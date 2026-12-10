import { afterEach, expect, setSystemTime, test } from "bun:test"
import type { PlanUsage } from "@comet/protocol"
import { until } from "../../test-support"
import { AppServer } from "./server"
import { fakeAppServer } from "./test-app-server"
import { Usage } from "./usage"

afterEach(() => setSystemTime())

const CHATGPT = { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, requiresOpenaiAuth: true }
const WINDOW = { usedPercent: 12, windowDurationMins: 300, resetsAt: null }

function usage(intervalMs = 0) {
  const codex = fakeAppServer()
  const published: (PlanUsage | undefined)[] = []
  const reader = new Usage(new AppServer(codex.launch), (reading) => void published.push(reading), intervalMs)
  codex.answer("account/read", CHATGPT)
  return { codex, published, reader }
}

const labels = (reading: PlanUsage | undefined) => reading?.windows.map(({ label, percent }) => [label, percent])

test("shows only the codex limit, even when another limit's update comes before the first read", async () => {
  const { codex, published, reader } = usage()
  codex.answer("account/rateLimits/read", () => {
    throw new Error("Offline")
  })
  // A failed read starts the app-server, so it can send updates, and leaves Comet knowing no limit.
  await reader.refresh().catch(() => undefined)
  codex.notify("account/rateLimits/updated", { rateLimits: { limitId: "gpt-6-sol", primary: { ...WINDOW, usedPercent: 90 }, secondary: null } })
  codex.notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: WINDOW, secondary: null } })
  await until(() => published.length === 1)
  expect(labels(published[0])).toEqual([["Session", 12]])
})

test("prefers the codex limit Codex lists by id over the one it reads first", async () => {
  const { codex, published, reader } = usage()
  codex.answer("account/rateLimits/read", {
    rateLimits: { limitId: "gpt-6-sol", primary: { ...WINDOW, usedPercent: 90 }, secondary: null },
    rateLimitsByLimitId: { codex: { limitId: "codex", primary: WINDOW, secondary: null } },
  })
  await reader.refresh()
  expect(labels(published.at(-1))).toEqual([["Session", 12]])
})

test("names a Free or Go plan's first window by the month when Codex sends no length", async () => {
  const { codex, published, reader } = usage()
  const unsized = { ...WINDOW, windowDurationMins: null }
  codex.answer("account/rateLimits/read", { rateLimits: { limitId: "codex", planType: "free", primary: unsized, secondary: null } })
  await reader.refresh()
  expect(labels(published.at(-1))).toEqual([["This month", 12]])
  // An update keeps the plan it does not name.
  codex.notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { ...unsized, usedPercent: 20 }, secondary: null } })
  await until(() => published.length === 2)
  expect(labels(published.at(-1))).toEqual([["This month", 20]])
  codex.answer("account/rateLimits/read", { rateLimits: { limitId: "codex", planType: "plus", primary: unsized, secondary: null } })
  await reader.refresh()
  expect(labels(published.at(-1))).toEqual([["Usage", 12]])
})

test("reads no plan usage for an account that is not a ChatGPT plan", async () => {
  const { codex, published, reader } = usage()
  codex.answer("account/rateLimits/read", { rateLimits: { limitId: "codex", primary: WINDOW, secondary: null } })
  await reader.refresh()
  expect(published).toHaveLength(1)
  for (const read of [
    { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    // A ChatGPT login the config does not send Codex's requests to, such as with another model provider.
    { ...CHATGPT, requiresOpenaiAuth: false },
  ]) {
    codex.answer("account/read", read)
    await reader.refresh()
    expect(published.at(-1)).toBeUndefined()
  }
  expect(codex.sent("account/rateLimits/read")).toHaveLength(1)
})

test("throttles back-to-back refresh calls within 60s, syncs rateLimits updates, and clears on clear()", async () => {
  const { codex, published, reader } = usage(60_000)
  codex.answer("account/rateLimits/read", { rateLimits: { limitId: "codex", primary: WINDOW, secondary: null } })
  await reader.refresh()
  await reader.refresh()
  expect(codex.sent("account/rateLimits/read")).toHaveLength(1)
  expect(published).toHaveLength(2)

  // Live notification updates cached poller value so throttled refresh reflects latest.
  codex.notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { ...WINDOW, usedPercent: 55 }, secondary: null } })
  await until(() => published.length === 3)
  await reader.refresh()
  expect(codex.sent("account/rateLimits/read")).toHaveLength(1)
  expect(labels(published.at(-1))).toEqual([["Session", 55]])

  // Advancing past 60s re-queries Codex.
  setSystemTime(new Date(Date.now() + 61_000))
  codex.answer("account/rateLimits/read", { rateLimits: { limitId: "codex", primary: { ...WINDOW, usedPercent: 77 }, secondary: null } })
  await reader.refresh()
  expect(codex.sent("account/rateLimits/read")).toHaveLength(2)
  expect(labels(published.at(-1))).toEqual([["Session", 77]])

  reader.clear()
  expect(published.at(-1)).toBeUndefined()
  const countAfterClear = published.length
  reader.clear()
  expect(published).toHaveLength(countAfterClear)
})
