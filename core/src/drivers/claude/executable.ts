import { realpathSync } from "node:fs"
import { which } from "../../platform/environment"

export const NO_CLAUDE_CODE = "Comet runs the Claude Code installed on this Mac, and found no `claude` on your PATH. Install Claude Code, then send again."

let found: string | undefined

export async function claudeCodePath(): Promise<string> {
  found ??= process.env.COMET_CLAUDE || which("claude") || undefined
  if (!found) throw new Error(NO_CLAUDE_CODE)
  return found
}

export async function claudeCodeFile(): Promise<string | undefined> {
  try {
    return realpathSync(await claudeCodePath())
  } catch {
    return undefined
  }
}
