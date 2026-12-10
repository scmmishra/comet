import type { SpawnOptions, Subprocess } from "bun"

// Bun copies the environment at start. Bun.spawn without `env` and Bun.which without `PATH` miss the login environment, so use these two functions.

export function spawn<const In extends SpawnOptions.Writable = "ignore", const Out extends SpawnOptions.Readable = "pipe", const Err extends SpawnOptions.Readable = "inherit">(
  command: string[],
  options: SpawnOptions.SpawnOptions<In, Out, Err> = {},
): Subprocess<In, Out, Err> {
  return Bun.spawn(command, { ...options, env: { ...process.env, ...options.env } })
}

export function which(command: string): string | null {
  return Bun.which(command, { PATH: process.env.PATH ?? "" })
}
