export const userShell = () => process.env.SHELL || "/bin/zsh"

export function loginShell(command?: string): string[] {
  const shell = userShell()
  return command === undefined ? [shell, "-l"] : [shell, "-l", "-c", command]
}
