import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { join } from "node:path"
import { applySocketMode, cleanupSocketFiles, CoreAlreadyRunningError, coreMetaPath, defaultSocketPath, prepareSocketPath, probeUnixSocket, socketPathFromArgs, standardSocketPath, writeCoreMeta } from "./socket"

const roots: string[] = []
const servers: { stop(): void }[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  delete process.env.COMET_SOCKET_MODE
  delete process.env.COMET_SOCKET
})

// A socket path must stay under macOS's 103 bytes, which the system temp folder can pass.
function root() {
  const dir = mkdtempSync("/tmp/cs-")
  roots.push(dir)
  return dir
}

const mode = (path: string) => statSync(path).mode & 0o777

function listen(path: string) {
  const server = Bun.serve({ unix: path, fetch: () => new Response("ok") })
  servers.push(server)
  return server
}

// A socket file with nothing listening, as a core that crashed leaves behind.
async function staleSocket(path: string) {
  const server: Server = createServer()
  await new Promise<void>((resolve) => server.listen(path, resolve))
  // Node removes its socket file on close, so the file is put back by hand.
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!existsSync(path)) writeFileSync(path, "")
}

test("prepareSocketPath makes the run folder only its owner may open", async () => {
  const dir = join(root(), "run")
  await prepareSocketPath(join(dir, "core.sock"))
  expect(mode(dir)).toBe(0o700)
})

test("prepareSocketPath tightens an existing run folder", async () => {
  const dir = join(root(), "run")
  mkdirSync(dir, { mode: 0o755 })
  await prepareSocketPath(join(dir, "core.sock"))
  expect(mode(dir)).toBe(0o700)
})

test("prepareSocketPath refuses a path over 103 bytes", async () => {
  const path = join(root(), "x".repeat(110), "core.sock")
  await expect(prepareSocketPath(path)).rejects.toThrow(/103-byte limit/)
})

test("prepareSocketPath removes a stale socket file", async () => {
  const path = join(root(), "run", "core.sock")
  mkdirSync(join(path, ".."), { recursive: true })
  await staleSocket(path)
  expect(existsSync(path)).toBe(true)
  await prepareSocketPath(path)
  expect(existsSync(path)).toBe(false)
})

test("prepareSocketPath refuses a socket a live core listens on", async () => {
  const path = join(root(), "core.sock")
  listen(path)
  expect(await probeUnixSocket(path)).toBe(true)
  const error = await prepareSocketPath(path).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(CoreAlreadyRunningError)
  expect((error as Error).message).toBe(`Comet core is already running at ${path}.`)
  expect(existsSync(path)).toBe(true)
})

test("prepareSocketPath throws a plain error, not CoreAlreadyRunningError, for a path over the limit", async () => {
  const error = await prepareSocketPath(join(root(), "x".repeat(110), "core.sock")).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(CoreAlreadyRunningError)
})

test("standardSocketPath ignores COMET_SOCKET, and defaultSocketPath follows it", () => {
  delete process.env.COMET_SOCKET
  const standard = standardSocketPath()
  expect(standard).toEndWith("/run/core.sock")
  expect(defaultSocketPath()).toBe(standard)
  process.env.COMET_SOCKET = "/tmp/other.sock"
  expect(standardSocketPath()).toBe(standard)
  expect(defaultSocketPath()).toBe("/tmp/other.sock")
  process.env.COMET_SOCKET = ""
  expect(defaultSocketPath()).toBe(standard)
})

test("socketPathFromArgs reads --socket in both forms and ignores one with no value", () => {
  expect(socketPathFromArgs(["--socket", "/a/b"])).toBe("/a/b")
  expect(socketPathFromArgs(["--socket=/a/b"])).toBe("/a/b")
  expect(socketPathFromArgs(["--stdin-exit", "--socket", "/a/b", "--socket", "/c/d"])).toBe("/a/b")
  expect(socketPathFromArgs(["--socket=/a/b", "--socket", "/c/d"])).toBe("/a/b")
  expect(socketPathFromArgs(["--socket"])).toBeUndefined()
  expect(socketPathFromArgs(["--socket", ""])).toBeUndefined()
  expect(socketPathFromArgs(["--socket="])).toBeUndefined()
  expect(socketPathFromArgs(["--sockets", "/a/b", "--socketx=/c"])).toBeUndefined()
  expect(socketPathFromArgs(["/a/b"])).toBeUndefined()
  expect(socketPathFromArgs([])).toBeUndefined()
})

test("probeUnixSocket says false for a missing socket", async () => {
  expect(await probeUnixSocket(join(root(), "none.sock"))).toBe(false)
})

test("applySocketMode uses 0600 unless COMET_SOCKET_MODE gives a valid mode", () => {
  const path = join(root(), "core.sock")
  listen(path)
  applySocketMode(path)
  expect(mode(path)).toBe(0o600)
  process.env.COMET_SOCKET_MODE = "0660"
  applySocketMode(path)
  expect(mode(path)).toBe(0o660)
  for (const bad of ["999", "rw", "0o660", "66"]) {
    process.env.COMET_SOCKET_MODE = bad
    applySocketMode(path)
    expect(mode(path)).toBe(0o600)
  }
})

test("writeCoreMeta writes the meta file only its owner may read, and cleanupSocketFiles removes both files", () => {
  const path = join(root(), "core.sock")
  listen(path)
  const meta = { pid: process.pid, socket: path, version: "1.2.3", startedAt: 42 }
  writeCoreMeta(path, meta)
  expect(JSON.parse(readFileSync(coreMetaPath(path), "utf8"))).toEqual(meta)
  expect(mode(coreMetaPath(path))).toBe(0o600)
  cleanupSocketFiles(path)
  expect(existsSync(path)).toBe(false)
  expect(existsSync(coreMetaPath(path))).toBe(false)
})
