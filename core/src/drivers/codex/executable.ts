import { realpathSync, statSync } from "node:fs"
import { which } from "../../platform/environment"

const NO_CODEX = "Install the Codex CLI so `codex` is on your PATH."

let found: string | undefined

export function codexPath(): string | undefined {
  found ??= process.env.COMET_CODEX || which("codex") || undefined
  return found
}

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

export class CodexMissing extends Error {
  constructor() {
    super(NO_CODEX)
  }
}
