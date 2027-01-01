import type { SpawnOptions, Subprocess, SyncSubprocess } from "bun"

// Bun copies the environment at start. Bun.spawn/spawnSync without `env` and Bun.which without `PATH` miss the login environment, so use these helpers.

const closingProcesses = new Set<{ done: Promise<void>; forceKill: () => void }>()
const activeManagedProcesses = new Set<() => void>()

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
  let poll: ReturnType<typeof setInterval> | undefined
  const { promise: done, resolve } = Promise.withResolvers<void>()
  const finish = () => {
    if (finished) return
    finished = true
    if (timer !== undefined) clearTimeout(timer)
    if (poll !== undefined) clearInterval(poll)
    timer = poll = undefined
    closingProcesses.delete(entry)
    resolve()
  }
  const forceKill = () => {
    if (finished) return
    if (groupAlive(child.pid) || (child.exitCode === null && child.signalCode === null)) signalGroup(child, "SIGKILL")
    if (closePty) child.terminal?.close()
    finish()
  }
  const entry = { done, forceKill }

  closingProcesses.add(entry)
  signalGroup(child, "SIGTERM")

  timer = setTimeout(forceKill, graceMs)
  timer.unref?.()

  void child.exited.then(() => {
    // Keep the grace timer armed if grandchildren outlived the group leader, and finish promptly once they exit.
    if (!groupAlive(child.pid)) return finish()
    if (finished || poll !== undefined) return
    poll = setInterval(() => {
      if (!groupAlive(child.pid)) finish()
    }, 50)
    poll.unref?.()
  })
  return done
}

export function killActiveProcessesSync(): void {
  for (const stop of [...activeManagedProcesses]) stop()
  for (const entry of [...closingProcesses]) entry.forceKill()
}

export async function drainClosedProcesses(timeoutMs = 2_500): Promise<void> {
  for (const stop of [...activeManagedProcesses]) stop()
  if (closingProcesses.size === 0) return
  const entries = [...closingProcesses]
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    Promise.allSettled(entries.map((entry) => entry.done)).then(() => false),
    new Promise<true>((resolve) => {
      // Keep the drain deadline ref'd so Bun waits for forceKill and exit code during shutdown.
      timer = setTimeout(() => resolve(true), timeoutMs)
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (!timedOut) return
  for (const entry of [...closingProcesses]) entry.forceKill()
  await Bun.sleep(100)
}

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
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  const stoppedGate = Promise.withResolvers<void>()

  const stop = (becauseTimeout: boolean) => {
    if (stopped) return
    stopped = true
    timedOut = becauseTimeout
    activeManagedProcesses.delete(stopForShutdown)
    void terminateProcess(child, { graceMs: 500 })
    stoppedGate.resolve()
  }
  const stopForShutdown = () => stop(false)
  const onAbort = () => stop(false)
  if (managed) {
    activeManagedProcesses.add(stopForShutdown)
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
  const pipesDone = Promise.all([
    readAll(outReader, (chunk) => { stdout += chunk }),
    readAll(errReader, (chunk) => { stderr += chunk }),
  ])

  try {
    const code = await child.exited
    // Keep timeout and abort armed until pipes drain so descendants holding stdio cannot hang forever.
    const outcome = await Promise.race([
      pipesDone.then(() => "drained" as const),
      stoppedGate.promise.then(() => "stopped" as const),
    ])
    if (outcome === "stopped") {
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      const drained = await Promise.race([
        pipesDone.then(() => true),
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
    }
    return { code, stdout, stderr, timedOut }
  } finally {
    activeManagedProcesses.delete(stopForShutdown)
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    options.signal?.removeEventListener("abort", onAbort)
  }
}

export function openUrl(url: string) {
  spawn(["open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
}
