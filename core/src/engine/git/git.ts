import { existsSync } from "node:fs"
import { join } from "node:path"
import { spawn } from "../../platform/environment"

const TIMEOUT_MS = 30_000
export const CHECKOUT_TIMEOUT_MS = 10 * 60_000

const PIPE_GRACE_MS = 1_000
const MAX_ERROR_BYTES = 1024 * 1024

export interface GitOptions {
  readonly env?: Record<string, string>
  readonly maxBytes?: number
  readonly overflow?: "truncate" | "error"
  readonly input?: string
  readonly timeoutMs?: number
  readonly onErrors?: (text: string) => void
  readonly signal?: AbortSignal
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message)
  }
}

export const TRUNCATED = "\n\n[truncated]"

export async function git(dir: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
  const command = args.find((arg, index) => arg !== "-c" && args[index - 1] !== "-c")
  const { signal } = options
  if (signal?.aborted) throw abortError(command)
  const binary = await gitBinary()
  if (signal?.aborted) throw abortError(command)
  const stdin = options.input === undefined ? "ignore" : new Blob([options.input])
  const timeout = options.timeoutMs ?? TIMEOUT_MS
  const child = spawn([binary, ...args], { cwd: dir, stdin, stdout: "pipe", stderr: "pipe", env: gitEnv(options.env), timeout })
  const started = Date.now()
  const [output, errors] = [new CappedRead(child.stdout, options.maxBytes), new CappedRead(child.stderr, MAX_ERROR_BYTES)]
  let aborted = false
  const onAbort = () => {
    aborted = true
    output.stop()
    errors.stop()
    try {
      child.kill()
    } catch {
    }
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted && !aborted) onAbort()
  try {
    const code = await child.exited
    if (!aborted) await Promise.race([Promise.all([output.done, errors.done]), Bun.sleep(PIPE_GRACE_MS)])
    output.stop()
    errors.stop()
    if (aborted || signal?.aborted) throw abortError(command)
    options.onErrors?.(errors.text())
    if (output.overflowed) {
      if (options.overflow !== "truncate") throw new Error(`git ${command} printed more than ${options.maxBytes} bytes.`)
      return output.text() + TRUNCATED
    }
    if (child.signalCode && Date.now() - started >= timeout) throw new Error(`git ${command} took longer than ${timeout / 1000} s.`)
    if (child.signalCode) throw new Error(`git ${command} was stopped by ${child.signalCode}.`)
    if (code !== 0) throw new GitError(`git ${command} failed: ${errors.text().trim()}`, code)
    return output.text()
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }
}

function abortError(command: string | undefined): Error {
  const error = new Error(`git ${command ?? ""} was aborted.`.replace(/\s+/g, " "))
  error.name = "AbortError"
  return error
}

let found: { readonly path: string | undefined; readonly binary: Promise<string> } | undefined

export function gitBinary(): Promise<string> {
  const path = process.env.PATH
  if (found && found.path === path) return found.binary
  found = { path, binary: lookUpGit() }
  return found.binary
}

async function lookUpGit(): Promise<string> {
  try {
    const child = spawn(["git", "--exec-path"], { stdout: "pipe", stderr: "ignore" })
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    const binary = join(out.trim(), "git")
    return code === 0 && existsSync(binary) ? binary : "git"
  } catch {
    return "git"
  }
}

function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  // Git reads config from the environment as GIT_CONFIG_COUNT entries, so Comet adds one after any the user set.
  const count = Number(process.env.GIT_CONFIG_COUNT) || 0
  return {
    // Comet never takes Git's optional locks, because they would get in the way of the user's own git.
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: String(count + 1),
    // A bare repository inside a project is never used on its own, because its config could run commands.
    [`GIT_CONFIG_KEY_${count}`]: "safe.bareRepository",
    [`GIT_CONFIG_VALUE_${count}`]: "explicit",
    ...extra,
  }
}

class CappedRead {
  private readonly chunks: Uint8Array[] = []
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  overflowed = false
  readonly done: Promise<void>

  constructor(stream: ReadableStream<Uint8Array>, maxBytes = Infinity) {
    this.reader = stream.getReader()
    this.done = this.read(maxBytes).catch(() => undefined)
  }

  private async read(maxBytes: number) {
    for (let size = 0; ; ) {
      const { done, value } = await this.reader.read()
      if (done) return
      this.overflowed = size + value.length > maxBytes
      this.chunks.push(this.overflowed ? value.subarray(0, maxBytes - size) : value)
      if (this.overflowed) return this.stop()
      size += value.length
    }
  }

  stop() {
    void this.reader.cancel().catch(() => undefined)
  }

  text(): string {
    const text = new TextDecoder().decode(Buffer.concat(this.chunks))
    return this.overflowed ? text.replace(/\uFFFD+$/, "") : text
  }
}
