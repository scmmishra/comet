import { spawn } from "./environment"
import { textEnd } from "./text"
import type { Transport } from "./json-rpc"

const STDERR_TAIL = 2000
const REPORT_LINES = 5
const REPORT_CHARS = 500
const STDERR_DRAIN_MS = 100
const KILL_AFTER_MS = 2000

export interface Process extends Transport {
  stderr(): string
  onStderrLine(listener: (line: string) => void): void
  readonly exited: Promise<number>
}

export interface Spawned extends Process {
  readonly drained: Promise<void>
  signal(): string | null
}

export function run(command: string[], options: { readonly cwd?: string; readonly env?: Record<string, string | undefined> } = {}): Spawned {
  const child = spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", ...(options.cwd ? { cwd: options.cwd } : {}), env: options.env as Record<string, string> })
  let tail = ""
  let closing = false
  const listeners: ((line: string) => void)[] = []
  const drained = (async () => {
    for await (const line of lines(child.stderr)) {
      tail = textEnd(`${tail}${line}\n`, STDERR_TAIL)
      for (const listener of listeners) listener(line)
    }
  })()
  return {
    lines: lines(child.stdout),
    write: (line) => {
      child.stdin.write(`${line}\n`)
      child.stdin.flush()
    },
    close: () => {
      if (closing) return
      closing = true
      child.kill()
      // The check skips an exited program so its reused pid is never signalled.
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }, KILL_AFTER_MS)
      timer.unref()
      void child.exited.then(() => clearTimeout(timer))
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
      await Promise.race([program.drained, Bun.sleep(STDERR_DRAIN_MS)])
      throw new Error(describeEnd(name, code, program.signal(), program.stderr()))
    })(),
    write: (line) => {
      try {
        program.write(line)
      } catch (error) {
        if (!ended && (error as { code?: string }).code !== "EPIPE") throw error
      }
    },
  }
}

function describeEnd(name: string, code: number, signal: string | null, stderr: string): string {
  const how = signal ? `${name} was ended by ${signal}.` : `${name} exited with code ${code}.`
  const printed = stderrEnd(stderr)
  return printed ? `${how}\n\n${printed}` : how
}

function stderrEnd(stderr: string): string {
  const text = stderr.split("\n").slice(-REPORT_LINES).join("\n").trim()
  return text.length > REPORT_CHARS ? `…${textEnd(text, REPORT_CHARS)}` : text
}

export async function* lines(stream: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let start = 0
    let end: number
    while ((end = buffer.indexOf("\n", start)) >= 0) {
      yield buffer.slice(start, end)
      start = end + 1
    }
    if (start > 0) buffer = buffer.slice(start)
  }
  buffer += decoder.decode()
  if (buffer) yield buffer
}
