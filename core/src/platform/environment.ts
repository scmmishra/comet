import type { SpawnOptions, Subprocess } from "bun"

// Bun copies the environment at start. Bun.spawn without `env` and Bun.which without `PATH` miss the login environment, so use these two functions.

export function spawn<const In extends SpawnOptions.Writable = "ignore", const Out extends SpawnOptions.Readable = "pipe", const Err extends SpawnOptions.Readable = "inherit">(
  command: string[],
  options: SpawnOptions.SpawnOptions<In, Out, Err> = {},
): Subprocess<In, Out, Err> {
  return Bun.spawn(command, { ...options, env: { ...process.env, ...options.env } })
}

export const which = (command: string): string | null => Bun.which(command, { PATH: process.env.PATH ?? "" })

export async function execOutput(
  command: string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string | undefined>; readonly timeout?: number; readonly signal?: AbortSignal; readonly stdin?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  const child = spawn(command, {
    stdin: options.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env as Record<string, string> } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (options.stdin !== undefined && child.stdin) {
    child.stdin.write(options.stdin)
    child.stdin.end()
  }
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr, timedOut: child.killed && child.signalCode === "SIGTERM" && !options.signal?.aborted }
}

export function openUrl(url: string) {
  spawn(["open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
}
