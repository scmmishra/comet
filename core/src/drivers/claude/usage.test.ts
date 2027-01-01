import { afterEach, expect, setSystemTime, test } from "bun:test"
import type { PlanUsage } from "@comet/protocol"
import { applyRateLimit, Usage, usageFromResponse } from "./usage"

afterEach(() => setSystemTime())

test("reads the session and weekly windows from the usage response", () => {
  const usage = usageFromResponse({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42, resets_at: "2026-11-09T20:00:00Z" },
      seven_day: { utilization: 61, resets_at: null },
    },
  } as never)
  expect(usage).toEqual({
    windows: [
      { id: "five_hour", label: "Session", percent: 42, resetsAt: "2026-11-09T20:00:00Z" },
      { id: "seven_day", label: "This week", percent: 61 },
    ],
  })
})

test("has no reading where plan limits do not apply, or no window has a number", () => {
  expect(usageFromResponse({ rate_limits_available: false, rate_limits: null } as never)).toBeUndefined()
  expect(usageFromResponse({ rate_limits_available: false, rate_limits: { five_hour: { utilization: 42 } } } as never)).toBeUndefined()
  expect(usageFromResponse({ rate_limits_available: true, rate_limits: {} } as never)).toBeUndefined()
})

test("updates one window from a rate-limit event, keeping the windows in order", () => {
  const before: PlanUsage = { windows: [{ id: "five_hour", label: "Session", percent: 40 }, { id: "seven_day", label: "This week", percent: 60 }] }
  const after = applyRateLimit(before, { status: "allowed", rateLimitType: "five_hour", utilization: 0.45, resetsAt: 1_794_250_000 })
  expect(after?.windows.map((window) => [window.id, window.percent])).toEqual([
    ["five_hour", 45],
    ["seven_day", 60],
  ])
  expect(after?.windows[0]?.resetsAt).toBe(new Date(1_794_250_000_000).toISOString())
})

test("adds a window the reading lacked, in its place", () => {
  const before: PlanUsage = { windows: [{ id: "seven_day", label: "This week", percent: 60 }] }
  const after = applyRateLimit(before, { status: "allowed", rateLimitType: "five_hour", utilization: 0.1 })
  expect(after?.windows.map((window) => window.id)).toEqual(["five_hour", "seven_day"])
})

test("reads only the windows the response has", () => {
  const usage = usageFromResponse({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 130 } } } as never)
  expect(usage).toEqual({ windows: [{ id: "five_hour", label: "Session", percent: 100 }] })
})

test("updates the weekly window, and ignores an event for a limit Comet does not show or with no utilization", () => {
  const before: PlanUsage = { windows: [{ id: "five_hour", label: "Session", percent: 40 }] }
  expect(applyRateLimit(before, { status: "allowed", rateLimitType: "seven_day", utilization: 0.2 })).toEqual({
    windows: [{ id: "five_hour", label: "Session", percent: 40 }, { id: "seven_day", label: "This week", percent: 20 }],
  })
  expect(applyRateLimit(before, { status: "allowed", rateLimitType: "overage", utilization: 0.9 })).toBe(before)
  expect(applyRateLimit(before, { status: "allowed", rateLimitType: "five_hour" })).toBe(before)
})

test("publishes a rate-limit event that arrives before any reading", () => {
  const published: (PlanUsage | undefined)[] = []
  new Usage((usage) => published.push(usage)).rateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.3 })
  expect(published).toEqual([{ windows: [{ id: "five_hour", label: "Session", percent: 30 }] }])
})

test("reads each model's weekly window and the month's extra usage, after the plan's windows", () => {
  const usage = usageFromResponse({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42, resets_at: null },
      seven_day: { utilization: 61, resets_at: null },
      model_scoped: [
        { display_name: "Opus", utilization: 80, resets_at: "2026-12-14T00:00:00Z" },
        { display_name: "Sonnet", utilization: null, resets_at: null },
      ],
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1000, utilization: 90 },
    },
  } as never)
  expect(usage?.windows).toEqual([
    { id: "five_hour", label: "Session", percent: 42 },
    { id: "seven_day", label: "This week", percent: 61 },
    { id: "seven_day_opus", label: "This week · Opus", percent: 80, resetsAt: "2026-12-14T00:00:00Z" },
    { id: "extra_usage", label: "Extra usage", percent: 20 },
  ])
})

test("reads extra usage from its utilization without amounts, and leaves it out when it is off", () => {
  const read = (extra_usage: unknown) => usageFromResponse({ rate_limits_available: true, rate_limits: { extra_usage } } as never)?.windows
  expect(read({ is_enabled: true, monthly_limit: null, used_credits: null, utilization: 35 })).toEqual([{ id: "extra_usage", label: "Extra usage", percent: 35 }])
  expect(read({ is_enabled: false, monthly_limit: 5000, used_credits: 1000, utilization: 20 })).toBeUndefined()
})

test("updates the model's weekly window from a rate-limit event for the limit that includes overage", () => {
  const before: PlanUsage = {
    windows: [
      { id: "five_hour", label: "Session", percent: 40 },
      { id: "seven_day_opus", label: "This week · Opus", percent: 70 },
      { id: "extra_usage", label: "Extra usage", percent: 5 },
    ],
  }
  const event = { status: "allowed", rateLimitType: "seven_day_overage_included", utilization: 0.75 } as const
  expect(applyRateLimit(before, event)?.windows.map((window) => [window.id, window.percent])).toEqual([
    ["five_hour", 40],
    ["seven_day_opus", 75],
    ["extra_usage", 5],
  ])
  const plain: PlanUsage = { windows: [{ id: "five_hour", label: "Session", percent: 40 }] }
  expect(applyRateLimit(plain, event)).toBe(plain)
  expect(applyRateLimit(before, { status: "allowed", rateLimitType: "seven_day", utilization: 0.5 })?.windows.map((window) => window.id)).toEqual(["five_hour", "seven_day", "seven_day_opus", "extra_usage"])
})

test("Usage clears cached reading when rate_limits_available is false, keeps it on probe error, skips no-op rateLimit publishes, and clears on sign-out", async () => {
  const laterMinute = () => setSystemTime(new Date(Date.now() + 61_000))
  let result: { readonly usage: PlanUsage | undefined } | undefined = {
    usage: { windows: [{ id: "five_hour", label: "Session", percent: 30 }] },
  }
  const published: (PlanUsage | undefined)[] = []
  const usage = new Usage((u) => void published.push(u), async () => result)

  await usage.refresh()
  expect(published).toEqual([{ windows: [{ id: "five_hour", label: "Session", percent: 30 }] }])

  laterMinute()
  result = undefined
  await usage.refresh()
  expect(published.at(-1)).toEqual({ windows: [{ id: "five_hour", label: "Session", percent: 30 }] })

  const countBefore = published.length
  usage.rateLimit({ status: "allowed", rateLimitType: "unknown_limit", utilization: 0.9 } as never)
  expect(published).toHaveLength(countBefore)

  laterMinute()
  result = { usage: undefined }
  await usage.refresh()
  expect(published.at(-1)).toBeUndefined()

  laterMinute()
  result = { usage: { windows: [{ id: "five_hour", label: "Session", percent: 50 }] } }
  await usage.refresh()
  expect(published.at(-1)).toBeDefined()
  usage.clear()
  expect(published.at(-1)).toBeUndefined()
  const countAfterClear = published.length
  usage.clear()
  expect(published).toHaveLength(countAfterClear)
})

test("merges a rate-limit event arriving during the first probe onto the full probe result and suppresses late publishes after clear", async () => {
  const gate = Promise.withResolvers<{ readonly usage: PlanUsage | undefined } | undefined>()
  const published: (PlanUsage | undefined)[] = []
  const usage = new Usage((u) => void published.push(u), () => gate.promise)

  const first = usage.refresh()
  usage.rateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.5 })
  expect(published).toEqual([{ windows: [{ id: "five_hour", label: "Session", percent: 50 }] }])

  gate.resolve({
    usage: {
      windows: [
        { id: "five_hour", label: "Session", percent: 40 },
        { id: "seven_day", label: "This week", percent: 25 },
      ],
    },
  })
  await first
  expect(published.at(-1)).toEqual({
    windows: [
      { id: "five_hour", label: "Session", percent: 50 },
      { id: "seven_day", label: "This week", percent: 25 },
    ],
  })

  setSystemTime(new Date(Date.now() + 61_000))
  const gate2 = Promise.withResolvers<{ readonly usage: PlanUsage | undefined } | undefined>()
  const clearedPublished: (PlanUsage | undefined)[] = []
  const usage2 = new Usage((u) => void clearedPublished.push(u), () => gate2.promise)
  const second = usage2.refresh()
  usage2.clear()
  gate2.resolve({ usage: { windows: [{ id: "five_hour", label: "Session", percent: 10 }] } })
  await second
  expect(clearedPublished).toEqual([])
})
