import { afterEach, expect, setSystemTime, test } from "bun:test"
import { clampPercent, makePlanUsage, resetIsoFromSeconds, UsagePoller } from "./usage"

afterEach(() => setSystemTime())

test("formats percentages, plan usage objects, and timestamps consistently", () => {
  expect(clampPercent(-5)).toBe(0)
  expect(clampPercent(42)).toBe(42)
  expect(clampPercent(150)).toBe(100)
  expect(makePlanUsage([])).toBeUndefined()
  expect(makePlanUsage([{ id: "five_hour", label: "Session", percent: 20 }])).toEqual({
    windows: [{ id: "five_hour", label: "Session", percent: 20 }],
  })
  expect(resetIsoFromSeconds(undefined)).toBeUndefined()
  expect(resetIsoFromSeconds(0)).toBeUndefined()
  expect(resetIsoFromSeconds(1_794_250_000)).toBe(new Date(1_794_250_000_000).toISOString())
})

test("coalesces concurrent refreshes, caches across interval, and refreshes after TTL", async () => {
  setSystemTime(new Date(1_000_000))
  let calls = 0
  let pending = Promise.withResolvers<number>()
  const published: number[] = []
  const poller = new UsagePoller(
    () => {
      calls += 1
      return pending.promise
    },
    (val) => published.push(val),
    60_000,
  )

  const a = poller.refresh()
  const b = poller.refresh()
  expect(calls).toBe(1)
  pending.resolve(10)
  await Promise.all([a, b])
  expect(published).toEqual([10, 10])

  setSystemTime(new Date(1_030_000))
  await poller.refresh()
  expect(calls).toBe(1)
  expect(published).toEqual([10, 10, 10])

  setSystemTime(new Date(1_061_000))
  pending = Promise.withResolvers<number>()
  const next = poller.refresh()
  expect(calls).toBe(2)
  pending.resolve(20)
  await next
  expect(published).toEqual([10, 10, 10, 20])
})
