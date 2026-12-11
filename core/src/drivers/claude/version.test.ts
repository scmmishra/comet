import { expect, test } from "bun:test"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { claudeCodeVersion, installedVersion, updateChannel } from "./runtime"
import { tempFolder } from "../../test-support"

test("reads the update channel from Claude Code's settings, and falls back to latest", () => {
  const dir = tempFolder("claude-settings")
  const file = join(dir, "settings.json")
  writeFileSync(file, JSON.stringify({ autoUpdatesChannel: "stable" }))
  expect(updateChannel(file)).toBe("stable")
  writeFileSync(file, JSON.stringify({ autoUpdatesChannel: "nightly" }))
  expect(updateChannel(file)).toBe("latest")
  expect(updateChannel(join(dir, "missing.json"))).toBe("latest")
})

test("reads the installed version, and gives up on a Claude Code that does not answer", async () => {
  const dir = tempFolder("claude-version")
  const fake = (name: string, script: string) => {
    const path = join(dir, name)
    writeFileSync(path, `#!/bin/sh\n${script}\n`)
    chmodSync(path, 0o755)
    return path
  }
  expect(await installedVersion(fake("claude", "echo '2.1.3 (Claude Code)'"))).toBe("2.1.3")
  expect(await installedVersion(fake("stuck", "exec sleep 60"), 100)).toBeUndefined()
  const missing = join(dir, "missing-claude")
  expect(await installedVersion(missing)).toBeUndefined()
  expect(await claudeCodeVersion(async () => missing)).toMatchObject({ updateAvailable: false, updatable: false })
})
