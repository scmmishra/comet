import { expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { drainClosedProcesses, explainEnd, lines, run, terminateProcess, type Spawned } from "./process"
import { spawn } from "./environment"
import { JsonRpc } from "./json-rpc"

test("splits a byte stream into lines across chunks, and keeps a last line with no newline", async () => {
  const encode = (text: string) => new TextEncoder().encode(text)
  const stream = (async function* () {
    yield encode('{"a":')
    yield encode('1}\n{"b":2}\n{"c"')
    yield encode(":3}")
  })()
  const found: string[] = []
  for await (const line of lines(stream)) found.push(line)
  expect(found).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])
})

test("keeps a character whose bytes span two chunks, and an empty line", async () => {
  const bytes = new TextEncoder().encode("\nCafé\n")
  const split = bytes.indexOf(0xc3) + 1
  const stream = (async function* () {
    yield bytes.slice(0, split)
    yield bytes.slice(split)
  })()
  const found: string[] = []
  for await (const line of lines(stream)) found.push(line)
  expect(found).toEqual(["", "Café"])
})

test("writes each line to the program's stdin, in the folder it is given", async () => {
  const dir = realpathSync(tmpdir())
  const program = run(["/bin/sh", "-c", "pwd; read line; echo \"got $line\""], { cwd: dir })
  program.write("hello")
  const found: string[] = []
  for await (const line of program.lines) found.push(line)
  expect(found).toEqual([dir, "got hello"])
})

const exitWithin = (exited: Promise<number>, ms: number) => Promise.race([exited, Bun.sleep(ms).then(() => "running" as const)])

test("ends a program that exits on SIGTERM at once, and closing it twice is harmless", async () => {
  const program = run(["sleep", "600"])
  program.close()
  program.close()
  expect(await exitWithin(program.exited, 1000)).not.toBe("running")
})

test("kills a program that ignores SIGTERM after its grace period", async () => {
  const program = run(["/bin/sh", "-c", "trap '' TERM; exec sleep 600"])
  await Bun.sleep(200)
  program.close()
  expect(await exitWithin(program.exited, 1000)).toBe("running")
  expect(await exitWithin(program.exited, 3000)).not.toBe("running")
}, 10_000)

test("closes stdin on close and kills grandchildren that ignore SIGTERM after the wrapper exits", async () => {
  const eof = run(["/bin/sh", "-c", "trap '' TERM; cat >/dev/null; echo eof-seen"])
  const out: string[] = []
  const reading = (async () => { for await (const line of eof.lines) out.push(line) })()
  await Bun.sleep(100)
  eof.close()
  await reading
  expect(out).toEqual(["eof-seen"])

  const wrapper = run(["/bin/sh", "-c", "sh -c \"trap '' TERM; echo \\$\\$; exec sleep 600\" & wait"])
  let pidLine = ""
  for await (const line of wrapper.lines) {
    pidLine = line.trim()
    break
  }
  const grandchildPid = Number(pidLine)
  expect(grandchildPid).toBeGreaterThan(0)
  wrapper.close()
  await wrapper.exited
  await Bun.sleep(2_300)
  let alive = true
  try { process.kill(grandchildPid, 0) } catch { alive = false }
  expect(alive).toBe(false)
}, 10_000)

test("drainClosedProcesses waits for closing processes and force-kills them on timeout", async () => {
  const child = spawn(["/bin/sh", "-c", "trap '' TERM; exec sleep 600"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  })
  await Bun.sleep(100)
  void terminateProcess(child, { graceMs: 10_000 })
  await drainClosedProcesses(150)
  expect(await exitWithin(child.exited, 1_000)).not.toBe("running")
}, 10_000)

test("hands each stderr line to its listeners, and keeps the end of stderr", async () => {
  const program = run(["/bin/sh", "-c", "printf 'one\\ntw' >&2; sleep 0.1; printf 'o\\n' >&2"])
  const heard: string[] = []
  program.onStderrLine((line) => void heard.push(line))
  await program.exited
  await Bun.sleep(20)
  expect(heard).toEqual(["one", "two"])
  expect(program.stderr()).toBe("one\ntwo")
})

async function failureOf(command: string[]) {
  const rpc = new JsonRpc(explainEnd(run(command), "Codex"), { notification: () => {}, request: () => {}, closed: () => {} }, { versioned: false })
  return rpc.request("initialize").then(
    () => undefined,
    (error: Error) => error.message,
  )
}

test("a program that prints to stderr and exits says so in the error of a request it never answered", async () => {
  expect(await failureOf(["/bin/sh", "-c", "echo 'fake codex: config.toml is broken at line 7' >&2; exit 3"])).toBe("Codex exited with code 3.\n\nfake codex: config.toml is broken at line 7")
})

test("the error names a request made after the program had exited, not EPIPE", async () => {
  const program = run(["/bin/sh", "-c", "echo 'gone' >&2; exit 3"])
  await program.exited
  const rpc = new JsonRpc(explainEnd(program, "Codex"), { notification: () => {}, request: () => {}, closed: () => {} }, { versioned: false })
  await Bun.sleep(50)
  const error = await rpc.request("initialize").catch((error: Error) => error.message)
  expect(error).toBe("Codex exited with code 3.\n\ngone")
})

test("the error names the signal that ended the program, and keeps only the last lines of stderr", async () => {
  const noise = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\\n")
  expect(await failureOf(["/bin/sh", "-c", `printf '${noise}\\n' >&2; kill -9 $$`])).toBe("Codex was ended by SIGKILL.\n\nline 8\nline 9\nline 10\nline 11\nline 12")
  const long = await failureOf(["/bin/sh", "-c", "head -c 3000 /dev/zero | tr '\\0' x >&2; exit 1"])
  expect(long).toMatch(/^Codex exited with code 1\.\n\n…x{500}$/)
  const limit = await failureOf(["/bin/sh", "-c", "head -c 500 /dev/zero | tr '\\0' x >&2; exit 1"])
  expect(limit).toMatch(/^Codex exited with code 1\.\n\nx{500}$/)
})

function brokenStdin(failure: Error & { code?: string }) {
  const exit = Promise.withResolvers<number>()
  const program: Spawned = {
    lines: (async function* () {})(),
    write: () => {
      throw failure
    },
    close: () => {},
    stderr: () => "",
    onStderrLine: () => {},
    exited: exit.promise,
    drained: Promise.resolve(),
    signal: () => null,
  }
  return { program: explainEnd(program, "Codex"), exit: (code: number) => exit.resolve(code) }
}

test("drops a write that fails with EPIPE, and reports any other write that fails while the program runs", async () => {
  const epipe = brokenStdin(Object.assign(new Error("Broken pipe"), { code: "EPIPE" }))
  expect(() => epipe.program.write("{}")).not.toThrow()
  const full = brokenStdin(new Error("The pipe is full."))
  expect(() => full.program.write("{}")).toThrow("The pipe is full.")
  full.exit(1)
  await Bun.sleep(0)
  expect(() => full.program.write("{}")).not.toThrow()
})

test("a program that exits with nothing on stderr gives only how it exited", async () => {
  expect(await failureOf(["/bin/sh", "-c", "exit 0"])).toBe("Codex exited with code 0.")
})

test("flushes a trailing incomplete UTF-8 sequence and handles many lines in one chunk", async () => {
  const stream = (async function* () {
    yield new Uint8Array([0x61, 0x0a, 0xe2, 0x82])
  })()
  const found: string[] = []
  for await (const line of lines(stream)) found.push(line)
  expect(found).toEqual(["a", "\uFFFD"])

  const batch = Array.from({ length: 1000 }, (_, i) => `line-${i}`).join("\n")
  const encoded = new TextEncoder().encode(batch)
  const many: string[] = []
  for await (const line of lines((async function* () { yield encoded })())) many.push(line)
  expect(many).toHaveLength(1000)
  expect(many[0]).toBe("line-0")
  expect(many[999]).toBe("line-999")
})
