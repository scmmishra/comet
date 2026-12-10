import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { TabInfo } from "@comet/protocol"
import { LoopStore } from "../engine/store"
import * as dataFiles from "../platform/data-files"
import { tempFolder, until } from "../test-support"
import { SAVE_DEBOUNCE_MS, Store } from "./store"

let store: Store | undefined
let loopStore: LoopStore | undefined

beforeEach(() => {
  process.env.COMET_HOME = tempFolder("store-home")
})

afterEach(() => {
  store?.flush()
  store = undefined
  loopStore?.close()
  loopStore = undefined
  mock.restore()
})

function makeStore() {
  loopStore = new LoopStore(":memory:")
  store = new Store({ broadcast: () => {}, loopStore, tabsChanged: () => {}, threadShown: () => {} })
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

function tab(id: string, project: string): TabInfo {
  return { id, title: id, project, terminals: [], agent: "claude", model: "default", permissionMode: "default" }
}

test("frontTab is the active tab, else the first tab, else undefined", () => {
  const s = makeStore()
  expect(s.frontTab()).toBeUndefined()
  s.update({ tabs: [tab("a", "/work/a"), tab("b", "/work/b")] })
  expect(s.frontTab()?.id).toBe("a")
  s.update({ active: "b" })
  expect(s.frontTab()?.id).toBe("b")
  s.update({ active: "gone" })
  expect(s.frontTab()?.id).toBe("a")
})

test("a stale Space is taken once, and clearing it drops it", () => {
  const s = makeStore()
  s.update({ tabs: [tab("a", "/work/a")] })
  expect(s.takeSpaceStale("/work/a")).toBe(false)
  s.markSpaceStale("/work/a")
  expect(s.takeSpaceStale("/work/a")).toBe(true)
  expect(s.takeSpaceStale("/work/a")).toBe(false)
  s.markSpaceStale("/work/a")
  s.clearSpaceStale("/work/a")
  expect(s.takeSpaceStale("/work/a")).toBe(false)
})

test("closing a project's last tab drops its stale Space and keeps the others", () => {
  const s = makeStore()
  s.update({ tabs: [tab("a1", "/work/a"), tab("a2", "/work/a"), tab("b", "/work/b")] })
  s.markSpaceStale("/work/a")
  s.markSpaceStale("/work/b")
  s.update({ tabs: [tab("a2", "/work/a")] })
  expect(s.takeSpaceStale("/work/b")).toBe(false)
  expect(s.takeSpaceStale("/work/a")).toBe(true)
})
