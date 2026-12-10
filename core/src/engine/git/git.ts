import { existsSync } from "node:fs"
import { join } from "node:path"
import { abortError } from "../../platform/abort"
import { execOutput, spawn } from "../../platform/environment"

export const CHECKOUT_TIMEOUT_MS = 10 * 60_000, TRUNCATED = "\n\n[truncated]"
export interface GitOptions {
  readonly env?: Record<string, string>; readonly maxBytes?: number; readonly overflow?: "truncate" | "error"
  readonly input?: string; readonly timeoutMs?: number; readonly onErrors?: (text: string) => void; readonly signal?: AbortSignal
}
export class GitError extends Error { constructor(message: string, readonly code: number) { super(message) } }
const gitAbort = (command?: string) => abortError(command ? `git ${command}` : "git")

export async function git(dir: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
  const command = args.find((arg, i) => arg !== "-c" && args[i - 1] !== "-c"), { signal } = options
  if (signal?.aborted) throw gitAbort(command)
  const binary = await gitBinary()
  if (signal?.aborted) throw gitAbort(command)
  const timeout = options.timeoutMs ?? 30_000
  const child = spawn([binary, ...args], { cwd: dir, stdin: options.input === undefined ? "ignore" : new Blob([options.input]), stdout: "pipe", stderr: "pipe", env: gitEnv(options.env), timeout, ...(signal ? { signal } : {}) })
  const started = Date.now(), [output, errors] = [readCapped(child.stdout, options.maxBytes), readCapped(child.stderr, 1024 * 1024)]
  const stopPipes = () => { output.stop(); errors.stop() }
  signal?.addEventListener("abort", stopPipes, { once: true })
  if (signal?.aborted) stopPipes()
  try {
    const code = await child.exited
    if (!signal?.aborted) await Promise.race([Promise.all([output.done, errors.done]), Bun.sleep(1_000)])
    stopPipes()
    if (signal?.aborted) throw gitAbort(command)
    options.onErrors?.(errors.text())
    if (output.overflowed()) {
      if (options.overflow !== "truncate") throw new Error(`git ${command} printed more than ${options.maxBytes} bytes.`)
      return output.text() + TRUNCATED
    }
    if (child.signalCode && Date.now() - started >= timeout) throw new Error(`git ${command} took longer than ${timeout / 1000} s.`)
    if (child.signalCode) throw new Error(`git ${command} was stopped by ${child.signalCode}.`)
    if (code !== 0) throw new GitError(`git ${command} failed: ${errors.text().trim()}`, code)
    return output.text()
  } finally { stopPipes(); signal?.removeEventListener("abort", stopPipes) }
}

let found: { readonly path: string | undefined; readonly binary: Promise<string> } | undefined
export function gitBinary(): Promise<string> {
  const path = process.env.PATH
  if (found && found.path === path) return found.binary
  const binary = execOutput(["git", "--exec-path"]).then(({ code, stdout }) => { const t = join(stdout.trim(), "git"); return code === 0 && existsSync(t) ? t : "git" }, () => "git")
  return (found = { path, binary }).binary
}

function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  // Append to GIT_CONFIG_COUNT; skip optional locks; block bare repos inside projects whose config could run commands.
  const count = Number(process.env.GIT_CONFIG_COUNT) || 0
  return { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "safe.bareRepository", [`GIT_CONFIG_VALUE_${count}`]: "explicit", ...extra }
}

function readCapped(stream: ReadableStream<Uint8Array>, maxBytes = Infinity) {
  const chunks: Uint8Array[] = [], reader = stream.getReader()
  let overflowed = false
  const stop = () => { void reader.cancel().catch(() => undefined) }
  const done = (async () => {
    for (let size = 0; ; ) {
      const { done: eof, value } = await reader.read()
      if (eof) return
      overflowed = size + value.length > maxBytes
      chunks.push(overflowed ? value.subarray(0, maxBytes - size) : value)
      if (overflowed) return stop()
      size += value.length
    }
  })().catch(() => undefined)
  return { done, stop, overflowed: () => overflowed, text: () => { const s = new TextDecoder().decode(Buffer.concat(chunks)); return overflowed ? s.replace(/\uFFFD+$/, "") : s } }
}
