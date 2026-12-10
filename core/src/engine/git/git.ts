import { existsSync } from "node:fs"
import { join } from "node:path"
import { spawn } from "../../platform/environment"

/** How long a git command may run before Comet stops it, after T3 Code. */
const TIMEOUT_MS = 30_000
/**
 * How long a git command that checks out files may run. The user's post-checkout hook runs in it, and may
 * install packages. A hook that hangs still ends.
 */
export const CHECKOUT_TIMEOUT_MS = 10 * 60_000

/** How long output may still come once git has exited. A program a hook left running can hold git's pipes open for good. */
const PIPE_GRACE_MS = 1_000
/** How much of git's error output Comet reads, which is more than it shows. */
const MAX_ERROR_BYTES = 1024 * 1024

/** Ways a git command runs. `maxBytes` caps what Comet reads of its output. */
export interface GitOptions {
  readonly env?: Record<string, string>
  readonly maxBytes?: number
  /** Past `maxBytes`, "truncate" ends the output with a marker, and "error" fails. Defaults to "error". */
  readonly overflow?: "truncate" | "error"
  /** Written to git's standard input. */
  readonly input?: string
  /** How long git may run. */
  readonly timeoutMs?: number
  /** Gets what git printed as errors and warnings, also when git succeeds. */
  readonly onErrors?: (text: string) => void
  /** Stops git when it aborts, and makes the call fail with an `AbortError`. */
  readonly signal?: AbortSignal
}

/** Git ran and failed. `code` is its exit code. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message)
  }
}

/** Ends output cut at its cap. */
export const TRUNCATED = "\n\n[truncated]"

/**
 * Runs git in `dir` and returns its output. It throws with git's message when git fails, runs too long or
 * prints more than its cap allows.
 */
export async function git(dir: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
  // Settings come before the command's name.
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
      // Git already exited.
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

/** The error a git call fails with once its signal aborts. It is not a `GitError`, so callers never retry it. */
function abortError(command: string | undefined): Error {
  const error = new Error(`git ${command ?? ""} was aborted.`.replace(/\s+/g, " "))
  error.name = "AbortError"
  return error
}

/** The git binary found for the PATH it was looked up on. */
let found: { readonly path: string | undefined; readonly binary: Promise<string> } | undefined

/**
 * The binary `git` on the core's PATH runs, by Git's own record of where it lives. On a Mac, `git` is
 * often Apple's /usr/bin/git, a shim that looks up Xcode's tools on every run: it took 16.8 ms a run here,
 * against 4.8 ms for the binary it finds. Comet runs that binary. The PATH changes once the login shell's
 * arrives, so the binary is looked up again for a new PATH. A Git whose record names no binary runs as `git`.
 */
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
    // No git on PATH. Running `git` then fails with the error the user should see.
    return "git"
  }
}

/**
 * What Comet adds to git's environment. `spawn` adds it to the core's own.
 * - Comet never takes Git's optional locks, which would get in the way of the user's own git.
 * - A bare repository inside a project is never used on its own, after T3 Code. Its config could
 *   otherwise run a command, such as `core.fsmonitor`, when Comet reads the project.
 * Git reads config from the environment as GIT_CONFIG_COUNT entries, so Comet adds one after any the user set.
 */
function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const count = Number(process.env.GIT_CONFIG_COUNT) || 0
  return {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "safe.bareRepository",
    [`GIT_CONFIG_VALUE_${count}`]: "explicit",
    ...extra,
  }
}

/** Reads a stream up to `maxBytes`, and gives what it has read so far, cut on a character boundary. */
class CappedRead {
  private readonly chunks: Uint8Array[] = []
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  overflowed = false
  /** Resolves once the stream ends, the cap is reached, or the read is stopped. */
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
      // A stopped read cancels the stream, so git stops on a closed pipe instead of writing the rest.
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
