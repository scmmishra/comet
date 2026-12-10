import { realpathSync } from "node:fs"
import { which } from "../../platform/environment"

/** What to tell the user when Comet finds no Claude Code to run. */
export const NO_CLAUDE_CODE = "Comet runs the Claude Code installed on this Mac, and found no `claude` on your PATH. Install Claude Code, then send again."

let found: string | undefined

/**
 * The Claude Code that Comet runs: COMET_CLAUDE when set, else `claude` on the PATH, which the core takes from
 * the login shell at start. Comet runs the user's own install rather than one bundled with the Agent SDK, as
 * T3 Code does, so the app stays small and Claude Code updates on its own. A path once found is kept. A miss
 * is looked up again next time, so installing Claude Code needs no restart.
 */
export async function claudeCodePath(): Promise<string> {
  found ??= process.env.COMET_CLAUDE || which("claude") || undefined
  if (!found) throw new Error(NO_CLAUDE_CODE)
  return found
}

/**
 * The file Claude Code runs from, after T3 Code. An update points the installed link at a new version's file, so
 * a process started from another file runs an older version. Undefined when it cannot be read.
 */
export async function claudeCodeFile(): Promise<string | undefined> {
  try {
    return realpathSync(await claudeCodePath())
  } catch {
    return undefined
  }
}
