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
  const child = spawn(command, {
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env as Record<string, string> } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  const [stdout, stderr, code] = await Promise.all([Bun.readableStreamToText(child.stdout), Bun.readableStreamToText(child.stderr), child.exited])
  return { code, stdout, stderr, timedOut: child.killed && child.signalCode === "SIGTERM" && !options.signal?.aborted }
}

export function openUrl(url: string) {
  spawn(["open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
}
