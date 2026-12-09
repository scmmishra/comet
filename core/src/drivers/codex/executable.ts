import { realpathSync, statSync } from "node:fs"
import { which } from "../../platform/environment"

/** What to tell the user when Comet finds no Codex to run. */
const NO_CODEX = "Install the Codex CLI so `codex` is on your PATH."

let found: string | undefined

/**
 * The Codex CLI that Comet runs: COMET_CODEX when set, else `codex` on the PATH, which the core takes from
 * the login shell at start. A path once found is kept. A miss is looked up again next time, so installing
 * Codex needs no restart.
 */
export function codexPath(): string | undefined {
  found ??= process.env.COMET_CODEX || which("codex") || undefined
  return found
}

/**
 * Which Codex binary `codexPath` runs now: the file it leads to and when that file last changed. An upgrade
 * changes one or the other. Undefined when Comet finds no Codex, or cannot read the file.
 */
export function codexBinary(): string | undefined {
  const path = codexPath()
  if (!path) return undefined
  try {
    const file = realpathSync(path)
    return `${file}@${statSync(file).mtimeMs}`
  } catch {
    return undefined
  }
}

/** Comet found no Codex to run. Its message tells the user what to do. */
export class CodexMissing extends Error {
  constructor() {
    super(NO_CODEX)
  }
}
