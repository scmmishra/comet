import type { Subprocess } from "bun"
import { spawn } from "./environment"
import { textEnd } from "./text"
import type { Transport } from "./json-rpc"

export interface Process extends Transport {
  stderr(): string
  onStderrLine(listener: (line: string) => void): void
  readonly exited: Promise<number>
}

export interface Spawned extends Process {
  readonly drained: Promise<void>
  signal(): string | null
}

const closingProcesses = new Set<{ done: Promise<void>; forceKill: () => void }>()

function groupAlive(pid: number): boolean {
  if (process.platform === "win32") return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

function signalGroup(child: Subprocess, signal: NodeJS.Signals) {
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // On macOS, signalling a process group that is tearing down or exiting can throw ESRCH or EPERM.
    }
  }
  // Skip an exited program so its reused pid is never signalled.
  if (child.exitCode === null && child.signalCode === null) child.kill(signal)
}

export function terminateProcess(
  child: Subprocess,
  options: { readonly graceMs?: number; readonly closePty?: boolean } = {},
): Promise<void> {
  const graceMs = options.graceMs ?? 2_000
  const closePty = options.closePty ?? true
  if (closePty) child.terminal?.close()

  if ((child.exitCode !== null || child.signalCode !== null) && !groupAlive(child.pid)) {
    return Promise.resolve()
  }

  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const { promise: done, resolve } = Promise.withResolvers<void>()
  const finish = () => {
    if (finished) return
    finished = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    closingProcesses.delete(entry)
    resolve()
  }
  const forceKill = () => {
    if (finished) return
    signalGroup(child, "SIGKILL")
    if (closePty) child.terminal?.close()
    finish()
  }
  const entry = { done, forceKill }

  closingProcesses.add(entry)
  signalGroup(child, "SIGTERM")

  timer = setTimeout(forceKill, graceMs)
  timer.unref?.()

  void child.exited.then(() => {
    // Keep the grace timer armed if grandchildren outlived the group leader.
    if (!groupAlive(child.pid)) finish()
  })
  return done
}

export async function drainClosedProcesses(timeoutMs = 2_500): Promise<void> {
  if (closingProcesses.size === 0) return
  const entries = [...closingProcesses]
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    Promise.allSettled(entries.map((entry) => entry.done)).then(() => false),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs)
      timer.unref?.()
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (!timedOut) return
  for (const entry of [...closingProcesses]) entry.forceKill()
  await Bun.sleep(100)
}

export function run(command: string[], options: { readonly cwd?: string; readonly env?: Record<string, string | undefined> } = {}): Spawned {
  const child = spawn(command, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env as Record<string, string>,
    ...(process.platform !== "win32" ? { detached: true } : {}),
  })
  let tail = "", closing = false
  const listeners: ((line: string) => void)[] = []
  const drained = (async () => {
    for await (const line of lines(child.stderr)) {
      tail = textEnd(`${tail}${line}\n`, 2000)
      for (const listener of listeners) listener(line)
    }
  })()
  return {
    lines: lines(child.stdout),
    write: (line) => { child.stdin.write(`${line}\n`); child.stdin.flush() },
    close: () => {
      if (closing) return
      closing = true
      try {
        const ended = child.stdin.end()
        if (ended instanceof Promise) ended.catch(() => {})
      } catch {}
      void terminateProcess(child)
    },
    stderr: () => tail.trim(),
    onStderrLine: (listener) => void listeners.push(listener),
    exited: child.exited,
    drained,
    signal: () => (child.signalCode === null ? null : String(child.signalCode)),
  }
}

export function explainEnd(program: Spawned, name: string): Process {
  let ended = false
  void program.exited.then(() => (ended = true))
  return {
    ...program,
    lines: (async function* () {
      yield* program.lines
      const code = await program.exited
      await Promise.race([program.drained, Bun.sleep(100)])
      const sig = program.signal()
      const how = sig ? `${name} was ended by ${sig}.` : `${name} exited with code ${code}.`
      const text = program.stderr().split("\n").slice(-5).join("\n").trim()
      const printed = text.length > 500 ? `…${textEnd(text, 500)}` : text
      throw new Error(printed ? `${how}\n\n${printed}` : how)
    })(),
    write: (line) => {
      try { program.write(line) } catch (error) { if (!ended && (error as { code?: string }).code !== "EPIPE") throw error }
    },
  }
}

export async function* lines(stream: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let start = 0, end: number
    while ((end = buffer.indexOf("\n", start)) >= 0) {
      yield buffer.slice(start, end)
      start = end + 1
    }
    if (start > 0) buffer = buffer.slice(start)
  }
  buffer += decoder.decode()
  if (buffer) yield buffer
}
