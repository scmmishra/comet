import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { git, gitBinary, TRUNCATED } from "./git"
import { gitRepo } from "./test-support"

test("cuts output at its cap when asked, and fails past it otherwise", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n".repeat(1000) })
  const whole = await git(dir, ["show", "HEAD:a.ts"])
  expect(whole.length).toBe(4000)
  expect(await git(dir, ["show", "HEAD:a.ts"], { maxBytes: 10, overflow: "truncate" })).toBe(`one\none\non${TRUNCATED}`)
  await expect(git(dir, ["show", "HEAD:a.ts"], { maxBytes: 10 })).rejects.toThrow("more than 10 bytes")
  expect(await git(dir, ["show", "HEAD:a.ts"], { maxBytes: 4000 })).toBe(whole)
})

test("never runs in a bare repository found inside a project, whose config could run commands", async () => {
  const { dir, git: run } = gitRepo({ "a.ts": "one\n" })
  const bare = join(dir, "vendor", "trap.git")
  mkdirSync(bare, { recursive: true })
  Bun.spawnSync(["git", "init", "-q", "--bare", bare])
  run("config", "core.fsmonitor", "true")
  await expect(git(bare, ["rev-parse", "--git-dir"])).rejects.toThrow("cannot use bare repository")
  expect((await git(dir, ["rev-parse", "--show-toplevel"])).trim()).toEndWith(dir.split("/").pop()!)
})

test("reads its input from what Comet writes", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n" })
  expect((await git(dir, ["hash-object", "--stdin"], { input: "one\n" })).trim()).toBe((await git(dir, ["rev-parse", "HEAD:a.ts"])).trim())
})

test("runs the binary that git on the PATH names, and looks it up again when the PATH changes", async () => {
  const binary = await gitBinary()
  expect(binary).toEndWith("/git")
  expect(Bun.spawnSync([binary, "--version"]).stdout.toString()).toStartWith("git version")
  const path = process.env.PATH
  try {
    process.env.PATH = "/nowhere"
    expect(await gitBinary()).toBe("git")
  } finally {
    process.env.PATH = path
  }
  expect(await gitBinary()).toBe(binary)
})

test("does not wait for a program a hook left running, which holds git's output open", async () => {
  const { dir, git: run } = gitRepo({ "a.ts": "one\n" })
  writeFileSync(join(dir, ".git", "hooks", "post-checkout"), "#!/bin/sh\nsleep 20 &\necho \"hook says\" >&2\n", { mode: 0o755 })
  const started = Date.now()
  await git(dir, ["switch", "-c", "other"])
  expect(Date.now() - started).toBeLessThan(4000)
  expect(run("branch", "--show-current")).toBe("other")
})

test("stops git at the limit its caller gives, and names the limit", async () => {
  const { dir, git: run } = gitRepo({ "a.ts": "one\n" })
  writeFileSync(join(dir, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 })
  await expect(git(dir, ["switch", "-c", "other"], { timeoutMs: 1000 })).rejects.toThrow("git switch took longer than 1 s.")
  expect(run("branch", "--show-current")).toBe("other")
})

test("stops reading what a program git left running still writes, and names the signal that ended git", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n" })
  const before = process.memoryUsage().rss
  await git(dir, ["-c", "alias.flood=!yes flood & sleep 0.1", "flood"], { maxBytes: 1000, overflow: "truncate" })
  await git(dir, ["-c", "alias.flood=!yes flood >&2 & sleep 0.1", "flood"])
  await Bun.sleep(300)
  expect(process.memoryUsage().rss - before).toBeLessThan(300 * 1024 * 1024)
  await expect(git(dir, ["-c", "alias.die=!kill -9 $PPID", "die"])).rejects.toThrow("was stopped by SIGKILL")
})
