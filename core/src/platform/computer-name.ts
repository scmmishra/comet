import { hostname } from "node:os"
import { spawnSync } from "./environment"

export type CommandRunner = (command: string[]) => string | undefined
export interface ComputerNameOptions { readonly platform?: string; readonly run?: CommandRunner }

const runCommand: CommandRunner = (command) => {
  const result = spawnSync(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2_000 })
  return result.exitCode === 0 ? String(result.stdout) : undefined
}

// The name the user gave the Mac in System Settings, such as "Shivam’s Laptop". `os.hostname()` gives "Shivams-Laptop.local".
export function computerName({ platform = process.platform, run = runCommand }: ComputerNameOptions = {}): string {
  if (platform !== "darwin") return hostname()
  try { return run(["/usr/sbin/scutil", "--get", "ComputerName"])?.trim() || hostname() } catch { return hostname() }
}
