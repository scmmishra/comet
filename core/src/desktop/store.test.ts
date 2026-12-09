import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as dataFiles from "../platform/data-files"
import { tempFolder, until } from "../test-support"
import { SAVE_DEBOUNCE_MS, Store } from "./store"

let store: Store | undefined

beforeEach(() => {
  process.env.COMET_HOME = tempFolder("store-home")
})

afterEach(() => {
  store?.flush()
  store = undefined
  mock.restore()
})

function makeStore() {
  store = new Store({ broadcast: () => {}, tabsChanged: () => {}, threadShown: () => {} })
  return store
}

test("coalesces rapid updates into one debounced async write", async () => {
  const file = join(process.env.COMET_HOME!, "window.json")
  const writeSpy = spyOn(dataFiles, "writeJsonFileAsync")
  const s = makeStore()
  s.update({ recent: ["/work/a"] })
  s.update({ recent: ["/work/b"] })
  s.update({ recent: ["/work/c"] })
  // Debounced updates do not block synchronously on disk writes.
  expect(existsSync(file)).toBe(false)
  expect(writeSpy).toHaveBeenCalledTimes(0)

  await until(() => existsSync(file))
  await Bun.sleep(SAVE_DEBOUNCE_MS + 30)
  expect(writeSpy).toHaveBeenCalledTimes(1)
  expect(JSON.parse(readFileSync(file, "utf8")).recent).toEqual(["/work/c"])
})

test("flush writes pending state synchronously at once and cancels the debounce timer", async () => {
  const file = join(process.env.COMET_HOME!, "window.json")
  const writeAsyncSpy = spyOn(dataFiles, "writeJsonFileAsync")
  const s = makeStore()
  s.update({ active: "t1" })
  expect(existsSync(file)).toBe(false)
  s.flush()
  expect(existsSync(file)).toBe(true)
  expect(JSON.parse(readFileSync(file, "utf8")).active).toBe("t1")

  await Bun.sleep(SAVE_DEBOUNCE_MS + 30)
  expect(writeAsyncSpy).toHaveBeenCalledTimes(0)
})

test("persists updates made while an async write is already in flight", async () => {
  const file = join(process.env.COMET_HOME!, "window.json")
  const firstStarted = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  const original = dataFiles.writeJsonFileAsync
  let calls = 0
  spyOn(dataFiles, "writeJsonFileAsync").mockImplementation(async (path, value) => {
    calls++
    if (calls === 1) {
      firstStarted.resolve()
      await releaseFirst.promise
    }
    return original(path, value)
  })

  const s = makeStore()
  s.update({ active: "first" })
  await firstStarted.promise
  s.update({ active: "second" })
  releaseFirst.resolve()

  await until(() => calls >= 2 && existsSync(file) && JSON.parse(readFileSync(file, "utf8")).active === "second")
  expect(calls).toBe(2)
})
