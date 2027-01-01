import { expect, test } from "bun:test"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { drainClosedProcesses, execOutput, killActiveProcessesSync, spawn, spawnSync, terminateProcess, which } from "./environment"
import { tempFolder, until } from "../test-support"

const CORE_SRC = resolve(import.meta.dir, "..")
const ALLOWED = new Set(["platform/environment.ts", "test-support.ts"])

test("the core starts programs only through environment.ts", async () => {
  const offenders: string[] = []
  for await (const file of new Bun.Glob("**/*.ts").scan(CORE_SRC)) {
    const rel = file.replaceAll("\\", "/")
    if (rel.endsWith(".test.ts") || ALLOWED.has(rel)) continue
    if (/Bun\.(spawn|spawnSync|which)\b/.test(readFileSync(join(CORE_SRC, rel), "utf8"))) offenders.push(rel)
  }
  expect(offenders).toEqual([])
})

test("finds a program on the PATH as it is now, not as it was when the core started", () => {
  const folder = tempFolder("path")
  writeFileSync(join(folder, "comet-probe"), "#!/bin/sh\n")
  chmodSync(join(folder, "comet-probe"), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${folder}:${path}`
  try {
    expect(which("comet-probe")).toBe(join(folder, "comet-probe"))
  } finally {
    process.env.PATH = path
  }
})

test("spawn and spawnSync leave out a variable set to undefined, though the core has it", async () => {
  process.env.COMET_PROBE_VAR = "core"
  try {
    const script = 'printf "%s|%s" "${COMET_PROBE_VAR-unset}" "${COMET_PROBE_KEEP-unset}"'
    const sync = spawnSync(["/bin/sh", "-c", script], { env: { COMET_PROBE_VAR: undefined, COMET_PROBE_KEEP: "kept" }, stdout: "pipe" })
    expect(String(sync.stdout)).toBe("unset|kept")
    const child = spawn(["/bin/sh", "-c", script], { env: { COMET_PROBE_VAR: undefined }, stdout: "pipe" })
    expect(await new Response(child.stdout).text()).toBe("unset|unset")
    expect(String(spawnSync(["/bin/sh", "-c", script], { stdout: "pipe" }).stdout)).toBe("core|unset")
  } finally {
    delete process.env.COMET_PROBE_VAR
  }
})

test("execOutput returns promptly on timeout even when a grandchild holds pipes and ignores SIGTERM", async () => {
  const started = Date.now()
  const result = await execOutput(
    ["/bin/sh", "-c", "sh -c \"trap '' TERM; echo \\$\\$; sleep 60\" & child=$!; trap 'exit 0' TERM; wait $child"],
    { timeout: 150 },
  )
  const elapsed = Date.now() - started
  expect(result.timedOut).toBe(true)
  expect(elapsed).toBeLessThan(1_500)
  const grandchildPid = Number(result.stdout.trim())
  expect(grandchildPid).toBeGreaterThan(0)
  await until(() => {
    try { process.kill(grandchildPid, 0); return false } catch { return true }
  }, 2_000)
}, 10_000)

test("terminateProcess finishes promptly once a grandchild exits after the leader instead of waiting the full graceMs", async () => {
  const child = spawn(
    ["/bin/sh", "-c", "sh -c 'sleep 60 & p=$!; trap \"kill $p 2>/dev/null; sleep 0.15; exit 0\" TERM; echo ready; wait $p' & child=$!; trap 'exit 0' TERM; wait $child"],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true },
  )
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let seen = ""
  while (!seen.includes("ready")) {
    const { value, done } = await reader.read()
    if (done) break
    seen += decoder.decode(value, { stream: true })
  }
  reader.releaseLock()
  const started = Date.now()
  await terminateProcess(child, { graceMs: 3_000 })
  expect(Date.now() - started).toBeLessThan(1_500)
}, 10_000)

test("execOutput returns immediately when passed an already-aborted signal", async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await execOutput(["/bin/sh", "-c", "echo should-not-run"], { signal: controller.signal })
  expect(result).toEqual({ code: -1, stdout: "", stderr: "", timedOut: false })
})

test("execOutput keeps timeout armed after leader exits if a grandchild still holds stdout", async () => {
  const started = Date.now()
  const result = await execOutput(
    ["/bin/sh", "-c", "sh -c \"trap '' TERM; echo \\$\\$; sleep 60\" & exit 0"],
    { timeout: 150 },
  )
  expect(result.timedOut).toBe(true)
  expect(Date.now() - started).toBeLessThan(1_500)
  const grandchildPid = Number(result.stdout.trim())
  expect(grandchildPid).toBeGreaterThan(0)
  await until(() => {
    try { process.kill(grandchildPid, 0); return false } catch { return true }
  }, 2_000)
}, 10_000)

test("drainClosedProcesses stops an in-flight timeout-only execOutput child and its SIGTERM-ignoring grandchild", async () => {
  const started = Date.now()
  const running = execOutput(
    ["/bin/sh", "-c", "sh -c \"trap '' TERM; echo \\$\\$; sleep 60\" & child=$!; trap 'exit 0' TERM; wait $child"],
    { timeout: 60_000 },
  )
  await Bun.sleep(150)
  await drainClosedProcesses(2_000)
  const result = await running
  expect(result.timedOut).toBe(false)
  expect(Date.now() - started).toBeLessThan(2_500)
  const grandchildPid = Number(result.stdout.trim())
  expect(grandchildPid).toBeGreaterThan(0)
  await until(() => {
    try { process.kill(grandchildPid, 0); return false } catch { return true }
  }, 2_000)
}, 10_000)

test("killActiveProcessesSync synchronously kills an in-flight detached execOutput child and its SIGTERM-ignoring grandchild", async () => {
  const running = execOutput(
    ["/bin/sh", "-c", "sh -c \"trap '' TERM; echo \\$\\$; sleep 60\" & child=$!; trap 'exit 0' TERM; wait $child"],
    { timeout: 60_000 },
  )
  await Bun.sleep(150)
  killActiveProcessesSync()
  const result = await running
  expect(result.timedOut).toBe(false)
  const grandchildPid = Number(result.stdout.trim())
  expect(grandchildPid).toBeGreaterThan(0)
  await until(() => {
    try { process.kill(grandchildPid, 0); return false } catch { return true }
  }, 2_000)
}, 10_000)
