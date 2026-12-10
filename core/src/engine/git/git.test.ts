import { expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { git, gitBinary, TRUNCATED } from "./git"
import { gitRepo, tempFolder } from "../../test-support"

test("cuts output at its cap when asked, and fails past it otherwise", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n".repeat(1000) })
  const whole = await git(dir, ["show", "HEAD:a.ts"])
  expect(whole.length).toBe(4000)
  expect(await git(dir, ["show", "HEAD:a.ts"], { maxBytes: 10, overflow: "truncate" })).toBe(`one\none\non${TRUNCATED}`)
  await expect(git(dir, ["show", "HEAD:a.ts"], { maxBytes: 10 })).rejects.toThrow("more than 10 bytes")
  expect(await git(dir, ["show", "HEAD:a.ts"], { maxBytes: 4000 })).toBe(whole)
})

test("reads all of a long output, and cuts it at a cap past its first chunk", async () => {
  const { dir } = gitRepo({ "big.txt": "line\n".repeat(400_000) })
  expect(await git(dir, ["show", "HEAD:big.txt"])).toHaveLength(2_000_000)
  expect(await git(dir, ["show", "HEAD:big.txt"], { maxBytes: 100_000, overflow: "truncate" })).toBe("line\n".repeat(20_000) + TRUNCATED)
})

test("cuts output on a character boundary, and keeps a broken character git printed whole", async () => {
  const { dir } = gitRepo({ "a.txt": "é".repeat(10) })
  expect(await git(dir, ["show", "HEAD:a.txt"], { maxBytes: 5, overflow: "truncate" })).toBe(`éé${TRUNCATED}`)
  expect(await git(dir, ["-c", "alias.bad=!printf 'a\\377'", "bad"])).toBe("a\uFFFD")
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

test("reads its input from what Comet writes, and reads nothing when Comet writes nothing", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n" })
  expect((await git(dir, ["hash-object", "--stdin"], { input: "one\n" })).trim()).toBe((await git(dir, ["rev-parse", "HEAD:a.ts"])).trim())
  // The hash of an empty file.
  expect((await git(dir, ["hash-object", "--stdin"])).trim()).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391")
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
  // Comet looks the binary up once for each PATH.
  expect(gitBinary()).toBe(gitBinary())
})

test("runs git as git when git's record names no binary, or git fails to say", async () => {
  const [fake, empty] = [tempFolder("fake-git"), tempFolder("no-git")]
  const path = process.env.PATH
  try {
    writeFileSync(join(fake, "git"), `#!/bin/sh\necho ${empty}\n`, { mode: 0o755 })
    process.env.PATH = fake
    expect(await gitBinary()).toBe("git")
    writeFileSync(join(fake, "git"), `#!/bin/sh\necho ${fake}\nexit 1\n`, { mode: 0o755 })
    process.env.PATH = `${fake}:`
    expect(await gitBinary()).toBe("git")
  } finally {
    process.env.PATH = path
  }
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
  await expect(git(dir, ["-c", "alias.die=!kill -9 $PPID", "die"])).rejects.toThrow("git die was stopped by SIGKILL.")
})

test("runs no git for a signal that has already aborted, and fails with an AbortError", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n" })
  const controller = new AbortController()
  controller.abort()
  // The alias would write a file if git ran.
  const marker = join(dir, "ran")
  const error = await git(dir, ["-c", `alias.touch=!touch ${marker}`, "touch"], { signal: controller.signal }).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).name).toBe("AbortError")
  await Bun.sleep(100)
  expect(existsSync(marker)).toBe(false)
})

test("stops a running git when its signal aborts, and fails at once with an AbortError", async () => {
  const { dir } = gitRepo({ "a.ts": "one\n" })
  const controller = new AbortController()
  const started = Date.now()
  const running = git(dir, ["-c", "alias.wait=!sleep 20", "wait"], { signal: controller.signal }).catch((caught: unknown) => caught)
  await Bun.sleep(200)
  controller.abort()
  const error = await running
  expect((error as Error).name).toBe("AbortError")
  expect((error as Error).message).toBe("git wait was aborted.")
  expect(Date.now() - started).toBeLessThan(4000)
})
