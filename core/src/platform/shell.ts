import { basename } from "node:path"

export const userShell = () => process.env.SHELL || "/bin/zsh"

export function loginShell(command?: string): string[] {
  const shell = userShell()
  return command === undefined ? [shell, "-l"] : [shell, "-l", "-c", command]
}

// Tools such as mise and nvm put themselves on PATH in ~/.zshrc or ~/.bashrc, which only an interactive shell reads.
// That shell hands the command to a plain one: an interactive shell ignores SIGTERM and gives the command its own process group, so Stop would miss it.
// fish reads config.fish without -i.
export function interactiveShell(command: string): string[] {
  const shell = userShell()
  return basename(shell) === "fish" ? loginShell(command) : [shell, "-i", "-l", "-c", 'exec "$0" -c "$1"', shell, command]
}
