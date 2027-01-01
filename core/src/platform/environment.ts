import type { SpawnOptions, Subprocess, SyncSubprocess } from "bun"

// Bun copies the environment at start. Bun.spawn/spawnSync without `env` and Bun.which without `PATH` miss the login environment, so use these helpers.

export function spawn<const In extends SpawnOptions.Writable = "ignore", const Out extends SpawnOptions.Readable = "pipe", const Err extends SpawnOptions.Readable = "inherit">(
  command: string[],
  options: SpawnOptions.SpawnOptions<In, Out, Err> = {},
): Subprocess<In, Out, Err> {
  return Bun.spawn(command, { ...options, env: { ...process.env, ...options.env } })
}

export function spawnSync(command: string[], options: Parameters<typeof Bun.spawnSync>[1] = {}): SyncSubprocess {
  return Bun.spawnSync(command, { ...options, env: { ...process.env, ...options.env } })
}

export const which = (command: string): string | null => Bun.which(command, { PATH: process.env.PATH ?? "" })

export async function execOutput(
  command: string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string | undefined>; readonly timeout?: number; readonly signal?: AbortSignal; readonly stdin?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  if (options.signal?.aborted) return { code: -1, stdout: "", stderr: "", timedOut: false }
  const managed = options.timeout !== undefined || options.signal !== undefined
  const child = spawn(command, {
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env as Record<string, string> } : {}),
    ...(managed && process.platform !== "win32" ? { detached: true } : {}),
  })

  let timedOut = false
  let stopped = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined

  const signalGroup = (signal: NodeJS.Signals) => {
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, signal)
        return
      } catch {
        // On macOS, signalling a process group that is tearing down or exiting can throw ESRCH or EPERM.
      }
    }
    if (child.exitCode === null && child.signalCode === null) child.kill(signal)
  }
  const groupAlive = () => {
    if (process.platform === "win32") return false
    try {
      process.kill(-child.pid, 0)
      return true
    } catch (error) {
      return (error as { code?: string }).code === "EPERM"
    }
  }
  const stop = (becauseTimeout: boolean) => {
    if (stopped) return
    stopped = true
    timedOut = becauseTimeout
    signalGroup("SIGTERM")
    killTimer = setTimeout(() => {
      signalGroup("SIGKILL")
    }, 500)
    killTimer.unref?.()
  }
  const onAbort = () => stop(false)
  if (managed) {
    if (options.timeout !== undefined) {
      timeoutTimer = setTimeout(() => stop(true), options.timeout)
      timeoutTimer.unref?.()
    }
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true })
      if (options.signal.aborted) stop(false)
    }
  }

  let stdout = ""
  let stderr = ""
  const outReader = child.stdout.getReader()
  const errReader = child.stderr.getReader()
  const readAll = async (reader: ReadableStreamDefaultReader<Uint8Array>, append: (chunk: string) => void) => {
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (value) append(decoder.decode(value, { stream: true }))
      }
      append(decoder.decode())
    } catch {
      // Pipe cancelled or broken during teardown.
    }
  }
  const stdoutDone = readAll(outReader, (chunk) => { stdout += chunk })
  const stderrDone = readAll(errReader, (chunk) => { stderr += chunk })

  const code = await child.exited
  if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
  options.signal?.removeEventListener("abort", onAbort)
  if (killTimer !== undefined && !groupAlive()) {
    clearTimeout(killTimer)
    killTimer = undefined
  }

  if (stopped) {
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const drained = await Promise.race([
      Promise.all([stdoutDone, stderrDone]).then(() => true),
      new Promise<false>((resolve) => {
        drainTimer = setTimeout(() => resolve(false), 100)
        drainTimer.unref?.()
      }),
    ])
    if (drainTimer !== undefined) clearTimeout(drainTimer)
    if (!drained) {
      void outReader.cancel().catch(() => {})
      void errReader.cancel().catch(() => {})
    }
  } else {
    await Promise.all([stdoutDone, stderrDone])
  }
  return { code, stdout, stderr, timedOut }
}

export function openUrl(url: string) {
  spawn(["open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
}
