import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { until, useTempHome } from "../test-support"
import { turnOn } from "./test-plugins"
import { watchInstalls, watchSettings, type InstallChange } from "./watch"

beforeEach(() => useTempHome())
afterEach(() => mock.restore())

test("watchInstalls ignores .DS_Store, distinguishes config vs install changes, and attaches error listeners", async () => {
  const watchers: fs.FSWatcher[] = []
  const realWatch = fs.watch
  spyOn(fs, "watch").mockImplementation(((...args: unknown[]) => {
    const watcher = (realWatch as (...a: unknown[]) => fs.FSWatcher)(...args)
    watchers.push(watcher)
    return watcher
  }) as typeof fs.watch)

  const events: InstallChange[] = []
  const stop = watchInstalls((reason) => void events.push(reason))
  try {
    expect(watchers).toHaveLength(3)
    // Emitting an error on any watcher must not crash with an unhandled 'error' event.
    for (const watcher of watchers) watcher.emit("error", new Error("watch error"))

    // Non-plugin filenames like .DS_Store in plugins/ must not reload plugins.
    writeFileSync(join(process.env.COMET_HOME!, "plugins", ".DS_Store"), "junk")
    await Bun.sleep(400)
    expect(events).toEqual([])

    // Editing plugins.json emits a config-only change.
    turnOn({ everywhere: ["counter"] })
    await until(() => events.length === 1)
    expect(events).toEqual(["config"])

    // Adding a plugin folder emits an install change.
    mkdirSync(join(process.env.COMET_HOME!, "plugins", "valid-plugin"), { recursive: true })
    await until(() => events.length === 2)
    expect(events).toEqual(["config", "install"])
  } finally {
    stop()
  }

  const settingsWatchersStart = watchers.length
  const stopSettings = watchSettings(() => {})
  try {
    expect(watchers.length).toBeGreaterThan(settingsWatchersStart)
    for (const watcher of watchers.slice(settingsWatchersStart)) {
      expect(watcher.listenerCount("error")).toBeGreaterThan(0)
      watcher.emit("error", new Error("settings watch error"))
    }
  } finally {
    stopSettings()
  }
})
