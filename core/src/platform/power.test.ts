import { expect, test } from "bun:test"
import { PowerAssertion } from "./power"

function fakePower(platform = "darwin", pid = 4242) {
  const spawned: string[][] = []
  let kills = 0
  const power = new PowerAssertion({
    platform,
    pid,
    spawn: (args) => {
      spawned.push([...args])
      return { kill: () => { kills++ } }
    },
  })
  return { power, spawned, kills: () => kills }
}

test("spawns -i for active turns and releases when idle", () => {
  const { power, spawned, kills } = fakePower()
  power.update({ activeTurns: false, stayAwakePluggedIn: false })
  expect(spawned).toEqual([])
  power.update({ activeTurns: true, stayAwakePluggedIn: false })
  expect(spawned).toEqual([["-i", "-w", "4242"]])
  // Identical state does not respawn caffeinate.
  power.update({ activeTurns: true, stayAwakePluggedIn: false })
  expect(spawned.length).toBe(1)
  expect(kills()).toBe(0)
  power.update({ activeTurns: false, stayAwakePluggedIn: false })
  expect(kills()).toBe(1)
})

test("combines -i and -s when active turns run while plugged-in awake is enabled", () => {
  const { power, spawned, kills } = fakePower()
  power.update({ activeTurns: false, stayAwakePluggedIn: true })
  expect(spawned).toEqual([["-s", "-w", "4242"]])
  power.update({ activeTurns: true, stayAwakePluggedIn: true })
  expect(kills()).toBe(1)
  expect(spawned).toEqual([["-s", "-w", "4242"], ["-i", "-s", "-w", "4242"]])
  power.stop()
  expect(kills()).toBe(2)
  power.update({ activeTurns: true, stayAwakePluggedIn: false })
  expect(spawned.length).toBe(2)
})

test("is a no-op outside darwin", () => {
  const { power, spawned } = fakePower("linux")
  power.update({ activeTurns: true, stayAwakePluggedIn: true })
  expect(spawned).toEqual([])
})

test("transitions between -i -s, -s, -i, and idle and makes stop idempotent", () => {
  const { power, spawned, kills } = fakePower("darwin", 9001)
  power.update({ activeTurns: true, stayAwakePluggedIn: true })
  power.update({ activeTurns: false, stayAwakePluggedIn: true })
  power.update({ activeTurns: true, stayAwakePluggedIn: false })
  power.update({ activeTurns: false, stayAwakePluggedIn: false })
  expect(spawned).toEqual([
    ["-i", "-s", "-w", "9001"],
    ["-s", "-w", "9001"],
    ["-i", "-w", "9001"],
  ])
  expect(kills()).toBe(3)
  power.stop()
  power.stop()
  expect(kills()).toBe(3)
})
